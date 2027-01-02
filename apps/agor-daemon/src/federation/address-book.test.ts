import { describe, expect, it } from 'vitest';
import {
  FEDERATION_ADDRESS_DOWN_MS,
  FEDERATION_ADDRESS_VERIFIED_MS,
  FederationAddressBook,
} from './address-book';
import { FederationPeerClient } from './peer-client';

const KEY = 'agor_sk_peerkey_ABCDEFGHIJKLMNOP';
const HOME = 'http://home.example:3030';
const VPN = 'http://vpn.example:3030';
const LAN2 = 'http://lan2.example:3030';
const PEER = { peer_id: 'peer-1' as never, base_url: HOME, alternate_base_urls: [VPN, LAN2] };

const refused = () =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED', syscall: 'connect' }),
  });

const toolResult = (payload: unknown) =>
  Response.json({
    jsonrpc: '2.0',
    id: 1,
    result: { content: [{ type: 'text', text: JSON.stringify(payload) }] },
  });

type Handler = () => Response;

/** A network of addresses. `health` and `call` default to a working Agor daemon. */
function network() {
  const down = new Set<string>();
  const health = new Map<string, Handler>();
  const call = new Map<string, Handler>();
  const log: Array<{ host: string; path: string; authorized: boolean }> = [];
  let clock = 1_000;
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const headers = init?.headers as Record<string, string> | undefined;
    log.push({ host: url.origin, path: url.pathname, authorized: Boolean(headers?.Authorization) });
    expect(init?.redirect).toBe('error');
    if (down.has(url.origin)) throw refused();
    const handler = (url.pathname === '/health' ? health : call).get(url.origin);
    if (handler) return handler();
    if (url.pathname === '/health') return Response.json({ service: 'agor-daemon' });
    if (url.pathname === '/mcp') return toolResult({ status: 'running' });
    return Response.json({ cpu_count: 8 });
  };
  const book = new FederationAddressBook({ fetch, now: () => clock });
  const client = new FederationPeerClient({ addresses: book.sourceFor(PEER), apiKey: KEY, fetch });
  return {
    book,
    client,
    down,
    health,
    call,
    log,
    tick: (ms: number) => {
      clock += ms;
    },
    take: () => log.splice(0).map(({ host, path }) => `${host}${path}`),
  };
}

describe('FederationAddressBook', () => {
  it('uses the primary when it answers and caches it', async () => {
    const n = network();
    await n.client.capacity();
    await n.client.getTaskStatus('t');
    expect(n.take()).toEqual([`${HOME}/health`, `${HOME}/federation/capacity`, `${HOME}/mcp`]);
    expect(n.book.activeAddress(PEER)).toBe(HOME);
  });

  it('falls through to an alternate, then keeps preferring it', async () => {
    const n = network();
    n.down.add(HOME);
    await n.client.capacity();
    expect(n.take()).toEqual([`${HOME}/health`, `${VPN}/health`, `${VPN}/federation/capacity`]);
    n.down.clear();
    n.tick(FEDERATION_ADDRESS_VERIFIED_MS);
    await n.client.capacity();
    expect(n.take()).toEqual([`${VPN}/health`, `${VPN}/federation/capacity`]);
  });

  it('re-probes after a connection failure and retries a read on the new address', async () => {
    const n = network();
    await n.client.getTaskStatus('t');
    n.take();
    n.down.add(HOME);
    expect(await n.client.getTaskStatus('t')).toBe('running');
    expect(n.take()).toEqual([`${HOME}/mcp`, `${HOME}/health`, `${VPN}/health`, `${VPN}/mcp`]);
    expect(n.book.activeAddress(PEER)).toBe(VPN);
  });

  it('does not fail over on HTTP errors', async () => {
    for (const status of [400, 401, 403, 500]) {
      const n = network();
      n.call.set(HOME, () => new Response('no', { status }));
      await expect(n.client.capacity()).rejects.toMatchObject({
        code: status === 401 || status === 403 ? 'unauthorized' : 'bad_response',
      });
      expect(n.log.every((entry) => entry.host === HOME)).toBe(true);
    }
  });

  it('chooses the address before a create and never replays it', async () => {
    const create = {
      branch: (c: FederationPeerClient) =>
        c.createBranch({ repoId: 'r', boardId: 'b', branchName: 'x' }),
      session: (c: FederationPeerClient) => c.createSession({ branchId: 'b', prompt: 'go' }),
    };
    for (const run of Object.values(create)) {
      const n = network();
      await n.client.capacity();
      n.take();
      // The address dies between the probe and the create.
      n.call.set(HOME, () => {
        throw refused();
      });
      await expect(run(n.client)).rejects.toMatchObject({ code: 'unreachable' });
      expect(n.take()).toEqual([`${HOME}/health`, `${HOME}/mcp`]);
      // The next operation checks again rather than trusting the cached address.
      expect(n.book.activeAddress(PEER)).toBeNull();
    }
  });

  it('sends a create only to an address that just answered', async () => {
    const n = network();
    await n.client.capacity();
    n.take();
    n.down.add(HOME);
    n.call.set(VPN, () => toolResult({ session: { session_id: 's' }, taskId: 't' }));
    expect(await n.client.createSession({ branchId: 'b', prompt: 'go' })).toEqual({
      session_id: 's',
      task_id: 't',
    });
    expect(n.take()).toEqual([`${HOME}/health`, `${VPN}/health`, `${VPN}/mcp`]);
  });

  it('never sends the key to a probe or to a device that is not an Agor daemon', async () => {
    const n = network();
    n.health.set(HOME, () => Response.json({ hello: 'printer' }));
    n.health.set(VPN, () => new Response('login', { status: 401 }));
    await n.client.capacity();
    expect(n.log.filter((entry) => entry.authorized)).toEqual([
      { host: LAN2, path: '/federation/capacity', authorized: true },
    ]);
  });

  it('reports the reason for one address and a summary for several', async () => {
    const n = network();
    for (const address of [HOME, VPN, LAN2]) n.down.add(address);
    await expect(n.client.capacity()).rejects.toMatchObject({
      code: 'unreachable',
      message: 'Peer is unreachable at all 3 configured addresses',
    });
    n.take();
    // Briefly remembered, so a page of links does not probe once per link.
    await expect(n.client.capacity()).rejects.toMatchObject({ code: 'unreachable' });
    expect(n.take()).toEqual([]);
    n.tick(FEDERATION_ADDRESS_DOWN_MS);
    n.down.clear();
    await n.client.capacity();

    const solo = { ...PEER, peer_id: 'peer-2' as never, alternate_base_urls: [] };
    n.health.set(HOME, () => Response.json({ hello: 'printer' }));
    await expect(n.book.resolve(solo)).rejects.toMatchObject({
      code: 'bad_response',
      message: 'Peer /health is not an Agor daemon',
    });
  });

  it('stops using an address that is no longer configured', async () => {
    const n = network();
    n.down.add(HOME);
    await n.book.resolve(PEER);
    const edited = { ...PEER, alternate_base_urls: [LAN2] };
    expect(n.book.activeAddress(edited)).toBeNull();
    n.take();
    expect(await n.book.resolve(edited)).toBe(LAN2);
    expect(n.take()).toEqual([`${HOME}/health`, `${LAN2}/health`]);
  });
});
