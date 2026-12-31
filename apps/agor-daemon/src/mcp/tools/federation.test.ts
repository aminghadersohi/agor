import type { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it, vi } from 'vitest';
import type { McpContext } from '../server.js';
import { registerFederationTools } from './federation.js';

type Handler = (args: Record<string, unknown>) => Promise<{ content: { text: string }[] }>;

function setup(services: Record<string, Record<string, unknown>>) {
  const ctx = {
    app: {
      service: (name: string) => {
        const svc = services[name];
        if (!svc) throw new Error(`Unexpected service call: ${name}`);
        return svc;
      },
    },
    db: {},
    userId: 'user-1',
    authenticatedUser: { user_id: 'user-1', role: 'admin' },
    baseServiceParams: { provider: 'mcp', user: { user_id: 'user-1' } },
  } as unknown as McpContext;
  const handlers = new Map<string, Handler>();
  registerFederationTools(
    {
      registerTool: (name: string, _cfg: unknown, cb: Handler) => handlers.set(name, cb),
    } as unknown as McpServer,
    ctx
  );
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const handler = handlers.get(name);
    if (!handler) throw new Error(`${name} not registered`);
    return JSON.parse((await handler(args)).content[0].text);
  };
  return { call, handlers };
}

describe('federation MCP tools', () => {
  it('registers the three coordinator tools', () => {
    const { handlers } = setup({});
    expect([...handlers.keys()].sort()).toEqual([
      'agor_federation_capacity',
      'agor_federation_dispatch_session',
      'agor_federation_peers_list',
    ]);
  });

  it('lists peers through the admin-gated service with caller params', async () => {
    const find = vi.fn(async () => [{ peer_id: 'p1', name: 'macbook' }]);
    const { call } = setup({ 'federation-peers': { find } });
    expect(await call('agor_federation_peers_list')).toEqual({
      peers: [{ peer_id: 'p1', name: 'macbook' }],
    });
    expect(find).toHaveBeenCalledWith(expect.objectContaining({ provider: 'mcp' }));
  });

  it('reports local capacity and probes only enabled peers', async () => {
    const probe = vi.fn(async () => ({ ok: true, capacity: { cpu_count: 8 } }));
    const { call } = setup({
      'federation/capacity': { find: vi.fn(async () => ({ cpu_count: 16 })) },
      'federation-peers': {
        find: vi.fn(async () => [
          { peer_id: 'p1', name: 'on', enabled: true },
          { peer_id: 'p2', name: 'off', enabled: false },
        ]),
      },
      'federation-peers/:id/test': { create: probe },
    });
    const result = await call('agor_federation_capacity');
    expect(result.local).toEqual({ cpu_count: 16 });
    expect(result.peers).toEqual([
      { peer_id: 'p1', name: 'on', status: { ok: true, capacity: { cpu_count: 8 } } },
    ]);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledWith({}, expect.objectContaining({ route: { id: 'p1' } }));
  });

  it('maps dispatch arguments onto the dispatch service', async () => {
    const create = vi.fn(async () => ({ link_id: 'l1', remote_url: 'http://peer/s/x/' }));
    const { call } = setup({ 'federation/dispatch': { create } });
    const result = await call('agor_federation_dispatch_session', {
      peerId: 'p1',
      branchId: 'b1',
      prompt: 'go',
      sourceBranch: 'main',
    });
    expect(result.link.link_id).toBe('l1');
    expect(create).toHaveBeenCalledWith(
      { peer_id: 'p1', branch_id: 'b1', prompt: 'go', source_branch: 'main' },
      expect.objectContaining({ provider: 'mcp' })
    );
  });
});
