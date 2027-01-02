import { assertNoEgress } from '../../../../packages/core/src/test/no-egress';

assertNoEgress();

import { resolveFederationCleanupSettings } from '@agor/core/config';
import {
  BranchRepository,
  createTenantScopedDatabaseProxy,
  FederationPeerRepository,
  FederationSessionLinkRepository,
  federationPeers,
  generateId,
  RepoRepository,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  SessionRepository,
  select,
  TaskRepository,
  UsersRepository,
} from '@agor/core/db';
import type { AuthenticatedParams, Branch, Repo, UserID } from '@agor/core/types';
import { describe, expect, vi } from 'vitest';
import type { Database } from '../../../../packages/core/src/db/client';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import { FederationAddressBook } from './address-book';
import {
  decideArchiveResult,
  decideCleanup,
  decidePollOutcome,
  FEDERATION_CLEANUP_RETRY_BASE_MS,
  FEDERATION_POLL_GIVE_UP_MS,
  FEDERATION_POLL_INTERVAL_MS,
  FederationLinkPoller,
} from './link-poller';
import {
  type FederationPeerClient,
  FederationPeerError,
  type RemoteBranchSnapshot,
  type RemoteTaskSnapshot,
} from './peer-client';
import { FederationService, parseDispatchRequest, parsePeerInput, peerUiBase } from './service';

const TENANT = 'default';
const KEY = 'agor_sk_federation_test_key_0123456789';
const REMOTE_SESSION_ID = '01a2c564-9849-7607-9813-5753ac2de78c';

type FakeClient = Pick<
  FederationPeerClient,
  | 'capacity'
  | 'findRepoByRemoteUrl'
  | 'resolveBoardId'
  | 'createBranch'
  | 'createSession'
  | 'getTaskStatus'
  | 'getTask'
  | 'getBranch'
  | 'archiveBranch'
  | 'markDispatchedBranch'
>;

const BASE_SHA = 'a'.repeat(40);
const IDLE_BRANCH: RemoteBranchSnapshot = {
  missing: false,
  archived: false,
  pull_request_url: null,
  sessions: [{ session_id: REMOTE_SESSION_ID, status: 'idle', last_updated: null }],
};
const CLEAN_TASK: RemoteTaskSnapshot = {
  status: 'completed',
  sha_at_start: BASE_SHA,
  sha_at_end: BASE_SHA,
};

function fakeClient(overrides: Partial<FakeClient> = {}): FakeClient {
  return {
    capacity: vi.fn(async () => ({
      hostname: 'peer',
      platform: 'darwin',
      cpu_count: 8,
      loadavg: [0.5, 0.5, 0.5] as [number, number, number],
      load_per_cpu: 0.06,
      total_mem_bytes: 1,
      free_mem_bytes: 1,
      running_tasks: 0,
      power: { held: false, state: 'normal', reason: 'none' },
      observed_at: new Date(0).toISOString(),
    })),
    findRepoByRemoteUrl: vi.fn(async () => ({ repo_id: 'remote-repo' })),
    resolveBoardId: vi.fn(async (preferred) => preferred ?? 'remote-board'),
    createBranch: vi.fn(async () => ({ branch_id: 'remote-branch' })),
    createSession: vi.fn(async () => ({ session_id: REMOTE_SESSION_ID, task_id: 'remote-task' })),
    getTaskStatus: vi.fn(async () => 'running' as const),
    getTask: vi.fn(async () => CLEAN_TASK),
    getBranch: vi.fn(async () => IDLE_BRANCH),
    archiveBranch: vi.fn(async () => {}),
    markDispatchedBranch: vi.fn(async () => {}),
    ...overrides,
  };
}

async function fixture(
  raw: Database,
  client: FakeClient = fakeClient(),
  options: { outboundAllowed?: boolean; down?: Set<string> } = {}
) {
  const { down = new Set<string>(), ...serviceOptions } = options;
  // Answers /health for every address except those in `down`.
  const addressBook = new FederationAddressBook({
    fetch: async (url) => {
      if (down.has(new URL(url).origin)) throw new TypeError('fetch failed');
      return Response.json({ service: 'agor-daemon' });
    },
  });
  const db = createTenantScopedDatabaseProxy(raw);
  const scoped = <T>(fn: (unit: Database) => Promise<T>) =>
    runWithTenantDatabaseScope(db, TENANT, fn);
  const seed = await scoped(async (unit) => {
    const user = await new UsersRepository(unit).create({
      email: `${generateId()}@example.invalid`,
      name: 'Admin',
      role: 'admin',
    });
    const repo = await new RepoRepository(unit).create({
      repo_id: generateId(),
      slug: `fed-${generateId()}`,
      name: 'Repo',
      repo_type: 'remote',
      remote_url: 'git@github.com:org/repo.git',
      local_path: '/tmp/unused',
      default_branch: 'main',
    });
    const branch = await new BranchRepository(unit).create({
      branch_id: generateId(),
      repo_id: repo.repo_id,
      created_by: user.user_id,
      name: 'feature-x',
      ref: 'feature-x',
      branch_unique_id: Math.floor(Math.random() * 1_000_000),
      path: '/tmp/unused',
    });
    return { user, repo, branch };
  });
  const clientFactory = vi.fn(() => client as unknown as FederationPeerClient);
  const service = new FederationService({
    db,
    clientFactory,
    addressBook,
    powerAdmission: () => ({
      held: false,
      state: 'normal' as never,
      reason: 'none' as never,
      transitioned_at: new Date(0).toISOString(),
    }),
    local: {
      getBranch: async (id) => {
        if (id !== seed.branch.branch_id) throw new Error('not found');
        return seed.branch as unknown as Branch;
      },
      getRepo: async () => seed.repo as unknown as Repo,
    },
    now: () => new Date('2026-12-30T12:00:00Z'),
    ...serviceOptions,
  });
  const params = {
    user: { user_id: seed.user.user_id as UserID, role: 'admin' },
    authenticated: true,
  } as unknown as AuthenticatedParams;
  const run = <T>(fn: () => Promise<T>) => runWithTenantContext(TENANT, fn);
  const addPeer = (overrides: Record<string, unknown> = {}) =>
    run(() =>
      service.createPeer(
        { name: 'macbook', base_url: 'http://macbook.local:3030/', api_key: KEY, ...overrides },
        params
      )
    );
  return {
    db,
    scoped,
    seed,
    service,
    params,
    run,
    addPeer,
    client,
    clientFactory,
    addressBook,
    down,
  };
}

describe('peer input validation', () => {
  it('requires name, base_url and an agor_sk_ key on create', () => {
    expect(() => parsePeerInput({ name: 'a', base_url: 'http://h' }, 'create')).toThrow(/api_key/);
    expect(() => parsePeerInput({ name: 'a', api_key: KEY }, 'create')).toThrow(/base_url/);
    expect(() =>
      parsePeerInput({ name: 'a', base_url: 'http://h', api_key: 'sk-other' }, 'create')
    ).toThrow(/agor_sk_/);
    expect(() =>
      parsePeerInput({ name: 'a', base_url: 'http://h', api_key: KEY, extra: 1 }, 'create')
    ).toThrow(/Unknown/);
  });

  it('allows partial patches and clears optional URLs', () => {
    expect(parsePeerInput({ enabled: false, ui_url: '' }, 'patch')).toEqual({
      enabled: false,
      ui_url: null,
    });
  });

  it('validates, normalizes and dedupes alternate addresses in order', () => {
    const parse = (alternate_base_urls: unknown) =>
      parsePeerInput({ alternate_base_urls }, 'patch').alternate_base_urls;
    expect(
      parse(['http://B.example:3030/', 'http://a.example:3030', '', 'http://b.example:3030'])
    ).toEqual(['http://b.example:3030', 'http://a.example:3030']);
    expect(parse(null)).toEqual([]);
    expect(parse(undefined)).toBeUndefined();
    expect(() => parse('http://a.example')).toThrow(/array/);
    expect(() => parse([1])).toThrow(/alternate_base_urls\[0\]/);
    expect(() => parse(['http://a.example', 'http://u:p@b.example'])).toThrow(
      /alternate_base_urls\[1\].*credentials/
    );
    expect(() => parse(['http://169.254.169.254'])).toThrow(/link-local/);
  });

  it('bounds dispatch input', () => {
    expect(() => parseDispatchRequest({ peer_id: 'p', branch_id: 'b' })).toThrow(/prompt/);
    expect(() =>
      parseDispatchRequest({ peer_id: 'p', branch_id: 'b', prompt: 'x'.repeat(70 * 1024) })
    ).toThrow(/too large/);
  });
});

describe('FederationService', () => {
  dbTest('stores the API key sealed and never returns it', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer();
    expect(peer).toMatchObject({
      name: 'macbook',
      base_url: 'http://macbook.local:3030',
      enabled: true,
      api_key_hint: '6789',
    });
    expect(JSON.stringify(peer)).not.toContain(KEY);
    const listed = await f.run(() => f.service.listPeers());
    expect(JSON.stringify(listed)).not.toContain(KEY);

    const row = await f.scoped((unit) => select(unit).from(federationPeers).one());
    expect(row?.api_key_encrypted).toBeTruthy();
    expect(row?.api_key_encrypted).not.toContain(KEY);
    expect(
      await f.scoped((unit) => new FederationPeerRepository(unit).getApiKey(peer.peer_id))
    ).toBe(KEY);
  });

  dbTest('refuses outbound federation on multi-tenant deployments', async ({ db: raw }) => {
    const client = fakeClient();
    const f = await fixture(raw, client, { outboundAllowed: false });
    await expect(f.addPeer()).rejects.toThrow(/single-tenant/);
    // A row that predates the switch still cannot be probed or dispatched to.
    const peer = await f.scoped((unit) =>
      new FederationPeerRepository(unit).create({
        name: 'legacy',
        base_url: 'http://legacy.local:3030',
        api_key: KEY,
        created_by: f.seed.user.user_id as UserID,
      })
    );
    await expect(f.run(() => f.service.testPeer(peer.peer_id))).rejects.toThrow(/single-tenant/);
    await expect(
      f.run(() =>
        f.service.dispatch(
          { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'hi' },
          f.params
        )
      )
    ).rejects.toThrow(/single-tenant/);
    expect(f.clientFactory).not.toHaveBeenCalled();
    // Reads stay available so an operator can still see and remove old rows.
    expect(await f.run(() => f.service.listPeers())).toHaveLength(1);
  });

  dbTest('rejects duplicate peer names', async ({ db: raw }) => {
    const f = await fixture(raw);
    await f.addPeer();
    await expect(f.addPeer({ base_url: 'http://other:3030' })).rejects.toThrow(/already exists/);
  });

  dbTest('test records ok status with capacity, and typed failures', async ({ db: raw }) => {
    const client = fakeClient();
    const f = await fixture(raw, client);
    const peer = await f.addPeer();
    const ok = await f.run(() => f.service.testPeer(peer.peer_id));
    expect(ok).toMatchObject({ ok: true, capacity: { cpu_count: 8 } });
    expect(f.clientFactory).toHaveBeenCalledWith({
      addresses: expect.anything(),
      apiKey: KEY,
    });
    const stored = await f.run(() => f.service.getPeer(peer.peer_id));
    expect(stored.last_seen_at).toBe('2026-12-30T12:00:00.000Z');

    vi.mocked(client.capacity).mockRejectedValueOnce(
      new FederationPeerError('unauthorized', 'Peer rejected the API key')
    );
    const failed = await f.run(() => f.service.testPeer(peer.peer_id));
    expect(failed).toMatchObject({ ok: false, error_code: 'unauthorized' });
    expect((await f.run(() => f.service.getPeer(peer.peer_id))).last_status).toMatchObject({
      ok: false,
    });
  });

  dbTest('refuses to use a disabled peer', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer({ enabled: false });
    await expect(f.run(() => f.service.testPeer(peer.peer_id))).rejects.toThrow(/disabled/);
  });

  dbTest(
    'dispatch matches the repo, creates branch + session, and records a link',
    async ({ db: raw }) => {
      const client = fakeClient();
      const f = await fixture(raw, client);
      const peer = await f.addPeer({
        ui_url: 'http://macbook.local:5173',
        remote_board_id: 'bd-1',
      });
      const link = await f.run(() =>
        f.service.dispatch(
          { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'run the suite' },
          f.params
        )
      );
      expect(client.findRepoByRemoteUrl).toHaveBeenCalledWith('git@github.com:org/repo.git');
      expect(client.resolveBoardId).toHaveBeenCalledWith('bd-1');
      expect(client.createBranch).toHaveBeenCalledWith({
        repoId: 'remote-repo',
        boardId: 'bd-1',
        branchName: 'feature-x',
        sourceBranch: 'feature-x',
      });
      expect(client.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ branchId: 'remote-branch', prompt: 'run the suite' })
      );
      expect(link).toMatchObject({
        peer_id: peer.peer_id,
        local_branch_id: f.seed.branch.branch_id,
        remote_session_id: REMOTE_SESSION_ID,
        remote_task_id: 'remote-task',
        status: 'dispatched',
      });
      expect(link.remote_url.startsWith('http://macbook.local:5173/')).toBe(true);
      expect(link.remote_url).toContain(REMOTE_SESSION_ID.slice(0, 8));
      expect(
        await f.run(() => f.service.listLinks({ local_branch_id: f.seed.branch.branch_id }))
      ).toHaveLength(1);
    }
  );

  dbTest(
    'dispatch fails clearly when the peer lacks the repo and writes no link',
    async ({ db: raw }) => {
      const client = fakeClient({ findRepoByRemoteUrl: vi.fn(async () => null) });
      const f = await fixture(raw, client);
      const peer = await f.addPeer();
      const error = await f
        .run(() =>
          f.service.dispatch(
            { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
            f.params
          )
        )
        .catch((e: unknown) => e as { message: string; data?: { code?: string } });
      expect(error.message).toMatch(/no repository/);
      expect(error.data?.code).toBe('repo_not_found');
      expect(client.createBranch).not.toHaveBeenCalled();
      expect(await f.run(() => f.service.listLinks())).toHaveLength(0);
    }
  );

  dbTest('removing a peer removes its links', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer();
    await f.run(() =>
      f.service.dispatch(
        { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
        f.params
      )
    );
    await f.run(() => f.service.removePeer(peer.peer_id));
    expect(await f.run(() => f.service.listPeers())).toHaveLength(0);
    expect(await f.run(() => f.service.listLinks())).toHaveLength(0);
  });

  dbTest('capacity reports host load, power hold and active tasks', async ({ db: raw }) => {
    const f = await fixture(raw);
    await f.scoped(async (unit) => {
      const session = await new SessionRepository(unit).create({
        branch_id: f.seed.branch.branch_id,
        created_by: f.seed.user.user_id,
        agentic_tool: 'claude-code',
      } as never);
      await new TaskRepository(unit).create({
        session_id: session.session_id,
        created_by: f.seed.user.user_id,
        status: 'running',
        full_prompt: 'x',
      } as never);
    });
    const capacity = await f.run(() => f.service.localCapacity());
    expect(capacity.running_tasks).toBe(1);
    expect(capacity.cpu_count).toBeGreaterThan(0);
    expect(capacity.power).toEqual({ held: false, state: 'normal', reason: 'none' });
  });
});

describe('alternate peer addresses', () => {
  const PRIMARY = 'http://home.example:3030';
  const ALTERNATE = 'http://vpn.example:3030';
  const TWO = { base_url: PRIMARY, alternate_base_urls: [ALTERNATE] };

  dbTest('keeps peers without alternates on their single address', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer();
    expect(peer).toMatchObject({ alternate_base_urls: [], active_base_url: null });
    await f.run(() => f.service.testPeer(peer.peer_id));
    expect((await f.run(() => f.service.getPeer(peer.peer_id))).active_base_url).toBe(
      peer.base_url
    );
  });

  dbTest('stores alternates without the primary and enforces the cap', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer({
      base_url: PRIMARY,
      alternate_base_urls: [`${PRIMARY}/`, ALTERNATE],
    });
    expect(peer.alternate_base_urls).toEqual([ALTERNATE]);
    // Unrelated edits keep the list; promoting an alternate removes the duplicate.
    const renamed = await f.run(() => f.service.patchPeer(peer.peer_id, { name: 'laptop' }));
    expect(renamed.alternate_base_urls).toEqual([ALTERNATE]);
    const promoted = await f.run(() => f.service.patchPeer(peer.peer_id, { base_url: ALTERNATE }));
    expect(promoted).toMatchObject({ base_url: ALTERNATE, alternate_base_urls: [] });
    const six = Array.from({ length: 6 }, (_, i) => `http://h${i}.example:3030`);
    await expect(
      f.run(() => f.service.patchPeer(peer.peer_id, { alternate_base_urls: six }))
    ).rejects.toThrow(/at most 5/);
  });

  dbTest('test reports each address and which one is in use', async ({ db: raw }) => {
    const f = await fixture(raw, fakeClient(), { down: new Set([PRIMARY]) });
    const peer = await f.addPeer(TWO);
    const status = await f.run(() => f.service.testPeer(peer.peer_id));
    expect(status.ok).toBe(true);
    expect(status.addresses).toEqual([
      {
        base_url: PRIMARY,
        ok: false,
        in_use: false,
        error_code: 'unreachable',
        error: 'Peer is unreachable',
      },
      { base_url: ALTERNATE, ok: true, in_use: true },
    ]);
    const [listed] = await f.run(() => f.service.listPeers());
    expect(listed).toMatchObject({ active_base_url: ALTERNATE, last_status: status });
    expect(JSON.stringify(listed)).not.toContain(KEY);
  });

  dbTest('session links follow the address in use', async ({ db: raw }) => {
    const f = await fixture(raw);
    const peer = await f.addPeer({ ...TWO, ui_url: 'http://home.example:5173' });
    await f.run(() =>
      f.service.dispatch(
        { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
        f.params
      )
    );
    const host = async () =>
      new URL((await f.run(() => f.service.listLinks()))[0].remote_url).origin;
    expect(await host()).toBe('http://home.example:5173');

    // The poll loop notices the move with no other traffic to the peer.
    f.down.add(PRIMARY);
    await new FederationLinkPoller(f.db, {
      tenantId: TENANT,
      now: () => new Date('2026-12-30T11:00:00Z'),
      addressBook: f.addressBook,
      clientFactory: () => f.client as unknown as FederationPeerClient,
    }).checkOnce();
    expect(await host()).toBe('http://vpn.example:5173');
  });

  it('derives the UI address of an alternate from ui_url scheme and port', () => {
    const peer = { base_url: PRIMARY, ui_url: 'https://home.example:8443/agor' };
    expect(peerUiBase(peer, PRIMARY)).toBe('https://home.example:8443/agor');
    expect(peerUiBase(peer, ALTERNATE)).toBe('https://vpn.example:8443/agor');
    expect(peerUiBase(peer, 'http://[2001:db8::1]:3030')).toBe('https://[2001:db8::1]:8443/agor');
    expect(peerUiBase({ base_url: PRIMARY, ui_url: null }, ALTERNATE)).toBe(ALTERNATE);
  });
});

describe('decidePollOutcome', () => {
  const now = new Date('2026-12-30T12:00:00Z');
  const createdAt = new Date('2026-12-30T11:00:00Z');

  it('keeps polling live tasks and stops at terminal states', () => {
    expect(
      decidePollOutcome({ now, createdAt, previous: 'dispatched', observed: 'running' })
    ).toEqual({
      status: 'running',
      last_error: null,
      next_poll_at: new Date(now.getTime() + FEDERATION_POLL_INTERVAL_MS),
    });
    expect(
      decidePollOutcome({ now, createdAt, previous: 'running', observed: 'completed' }).next_poll_at
    ).toBeNull();
  });

  it('backs off when unreachable and keeps the last state on other errors', () => {
    const down = decidePollOutcome({
      now,
      createdAt,
      previous: 'running',
      observed: { error: new FederationPeerError('unreachable', 'down') },
    });
    expect(down.status).toBe('unreachable');
    expect(down.next_poll_at!.getTime()).toBeGreaterThan(
      now.getTime() + FEDERATION_POLL_INTERVAL_MS
    );
    const odd = decidePollOutcome({
      now,
      createdAt,
      previous: 'running',
      observed: { error: new FederationPeerError('remote_error', 'nope') },
    });
    expect(odd.status).toBe('running');
    expect(odd.last_error).toContain('remote_error');
  });

  it('gives up after the polling window', () => {
    const old = new Date(now.getTime() - FEDERATION_POLL_GIVE_UP_MS - 1);
    expect(
      decidePollOutcome({ now, createdAt: old, previous: 'running', observed: 'running' })
        .next_poll_at
    ).toBeNull();
  });
});

describe('FederationLinkPoller', () => {
  dbTest('mirrors the remote task status into due links', async ({ db: raw }) => {
    const client = fakeClient({ getTaskStatus: vi.fn(async () => 'completed' as const) });
    const f = await fixture(raw, client);
    const peer = await f.addPeer();
    const link = await f.run(() =>
      f.service.dispatch(
        { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
        f.params
      )
    );
    const poller = new FederationLinkPoller(f.db, {
      tenantId: TENANT,
      now: () => new Date('2026-12-30T12:01:00Z'),
      clientFactory: () => client as unknown as FederationPeerClient,
    });
    expect(await poller.checkOnce()).toBe(1);
    expect(client.getTaskStatus).toHaveBeenCalledWith('remote-task');
    const polled = await f.scoped((unit) =>
      new FederationSessionLinkRepository(unit).findById(link.link_id)
    );
    // Terminal: status polling stops and cleanup is scheduled 24h out.
    expect(polled).toMatchObject({
      status: 'completed',
      terminal_at: '2026-12-30T12:01:00.000Z',
      next_poll_at: '2026-12-31T12:01:00.000Z',
      cleanup_state: 'pending',
    });
    expect(await poller.checkOnce()).toBe(0);
    expect(client.getBranch).not.toHaveBeenCalled();
  });

  dbTest('marks links unreachable when their peer is disabled', async ({ db: raw }) => {
    const client = fakeClient();
    const f = await fixture(raw, client);
    const peer = await f.addPeer();
    const link = await f.run(() =>
      f.service.dispatch(
        { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
        f.params
      )
    );
    await f.run(() => f.service.patchPeer(peer.peer_id, { enabled: false }));
    const poller = new FederationLinkPoller(f.db, {
      tenantId: TENANT,
      now: () => new Date('2026-12-30T12:01:00Z'),
      clientFactory: () => client as unknown as FederationPeerClient,
    });
    await poller.checkOnce();
    expect(client.getTaskStatus).not.toHaveBeenCalled();
    expect(
      await f.scoped((unit) => new FederationSessionLinkRepository(unit).findById(link.link_id))
    ).toMatchObject({ status: 'unreachable' });
  });
});

describe('decideCleanup', () => {
  const settings = resolveFederationCleanupSettings(undefined);
  const terminalAt = new Date('2026-12-30T12:00:00Z');
  const at = (hours: number) => new Date(terminalAt.getTime() + hours * 60 * 60_000);
  const base = { terminalAt, settings, attempts: 0, remoteSessionId: REMOTE_SESSION_ID };

  it('waits, without calling the peer, until the window opens', () => {
    expect(decideCleanup({ ...base, now: at(23) })).toEqual({
      action: 'wait',
      cleanup_state: 'pending',
      cleanup_reason: 'waiting for the cleanup window',
      next_poll_at: at(24),
    });
    // Even with an observation in hand, nothing happens before the window.
    expect(
      decideCleanup({ ...base, now: at(23), observed: { branch: IDLE_BRANCH, task: CLEAN_TASK } })
        .action
    ).toBe('wait');
  });

  it('archives an idle branch with no work at 24h', () => {
    expect(
      decideCleanup({ ...base, now: at(24), observed: { branch: IDLE_BRANCH, task: CLEAN_TASK } })
    ).toMatchObject({ action: 'archive', cleanup_reason: 'cleanup window reached' });
  });

  it('keeps a branch with a pull request or commits until the keep window ends', () => {
    const withPr = { ...IDLE_BRANCH, pull_request_url: 'https://github.com/org/repo/pull/1' };
    const kept = decideCleanup({
      ...base,
      now: at(30),
      observed: { branch: withPr, task: CLEAN_TASK },
    });
    expect(kept).toMatchObject({ action: 'wait', cleanup_state: 'kept' });
    expect(kept.cleanup_reason).toContain('pull request');
    expect(kept.next_poll_at!.getTime()).toBeGreaterThan(at(30).getTime());

    const committed = decideCleanup({
      ...base,
      now: at(30),
      observed: { branch: IDLE_BRANCH, task: { ...CLEAN_TASK, sha_at_end: 'b'.repeat(40) } },
    });
    expect(committed.cleanup_reason).toContain('commits beyond its base');
    const dirty = decideCleanup({
      ...base,
      now: at(30),
      observed: { branch: IDLE_BRANCH, task: { ...CLEAN_TASK, sha_at_end: `${BASE_SHA}-dirty` } },
    });
    expect(dirty.cleanup_reason).toContain('uncommitted');
    // Unknown commit state is kept too (conservative).
    expect(
      decideCleanup({ ...base, now: at(30), observed: { branch: IDLE_BRANCH, task: null } })
        .cleanup_state
    ).toBe('kept');

    // 7 days after the Task ended the hold expires.
    expect(
      decideCleanup({ ...base, now: at(7 * 24), observed: { branch: withPr, task: CLEAN_TASK } })
    ).toMatchObject({ action: 'archive' });
  });

  it('never archives under an active session, and treats gone or archived as cleaned', () => {
    const busy = {
      ...IDLE_BRANCH,
      sessions: [{ session_id: REMOTE_SESSION_ID, status: 'running', last_updated: null }],
    };
    expect(
      decideCleanup({ ...base, now: at(30 * 24), observed: { branch: busy, task: CLEAN_TASK } })
    ).toMatchObject({ action: 'wait', cleanup_state: 'kept' });
    expect(
      decideCleanup({
        ...base,
        now: at(24),
        observed: { branch: { ...IDLE_BRANCH, missing: true }, task: null },
      })
    ).toMatchObject({ action: 'cleaned', cleanup_state: 'cleaned' });
    expect(
      decideCleanup({
        ...base,
        now: at(24),
        observed: { branch: { ...IDLE_BRANCH, archived: true }, task: null },
      })
    ).toMatchObject({ action: 'cleaned', cleanup_reason: 'already archived on the peer' });
  });

  it('retries errors with growing back-off', () => {
    const first = decideCleanup({
      ...base,
      now: at(24),
      observed: { error: new FederationPeerError('unreachable', 'down') },
    });
    expect(first).toMatchObject({ action: 'wait', cleanup_state: 'pending', cleanup_attempts: 1 });
    expect(first.next_poll_at!.getTime() - at(24).getTime()).toBe(FEDERATION_CLEANUP_RETRY_BASE_MS);
    const third = decideArchiveResult({
      ...base,
      attempts: 2,
      now: at(25),
      archiveReason: null,
      error: new FederationPeerError('remote_error', 'environment is running'),
    });
    expect(third.cleanup_attempts).toBe(3);
    expect(third.next_poll_at!.getTime() - at(25).getTime()).toBe(
      4 * FEDERATION_CLEANUP_RETRY_BASE_MS
    );
    expect(third.cleanup_reason).toContain('environment is running');
  });
});

describe('FederationLinkPoller remote branch cleanup', () => {
  const T = new Date('2026-12-30T12:01:00Z');
  const hours = (n: number) => new Date(T.getTime() + n * 60 * 60_000);

  async function terminalLink(raw: Database, client: FakeClient) {
    const f = await fixture(raw, client);
    const peer = await f.addPeer();
    const link = await f.run(() =>
      f.service.dispatch(
        { peer_id: peer.peer_id, branch_id: f.seed.branch.branch_id, prompt: 'go' },
        f.params
      )
    );
    let now = T;
    const poller = new FederationLinkPoller(f.db, {
      tenantId: TENANT,
      now: () => now,
      clientFactory: () => client as unknown as FederationPeerClient,
    });
    expect(await poller.checkOnce()).toBe(1);
    const read = () =>
      f.scoped((unit) => new FederationSessionLinkRepository(unit).findById(link.link_id));
    return {
      f,
      poller,
      read,
      at: (date: Date) => {
        now = date;
      },
    };
  }

  dbTest('marks the remote branch for the peer sweep at dispatch', async ({ db: raw }) => {
    const client = fakeClient({ getTaskStatus: vi.fn(async () => 'completed' as const) });
    await terminalLink(raw, client);
    expect(client.markDispatchedBranch).toHaveBeenCalledWith('remote-branch', {
      received_at: '2026-12-30T12:00:00.000Z',
    });
  });

  dbTest('archives once at 24h and is idempotent afterwards', async ({ db: raw }) => {
    const client = fakeClient({ getTaskStatus: vi.fn(async () => 'completed' as const) });
    const c = await terminalLink(raw, client);
    c.at(hours(23));
    expect(await c.poller.checkOnce()).toBe(0);
    expect(client.getBranch).not.toHaveBeenCalled();

    c.at(hours(24));
    expect(await c.poller.checkOnce()).toBe(1);
    expect(client.archiveBranch).toHaveBeenCalledTimes(1);
    expect(client.archiveBranch).toHaveBeenCalledWith('remote-branch');
    expect(await c.read()).toMatchObject({
      cleanup_state: 'cleaned',
      cleaned_at: hours(24).toISOString(),
      next_poll_at: null,
    });

    c.at(hours(24 * 30));
    expect(await c.poller.checkOnce()).toBe(0);
    expect(client.archiveBranch).toHaveBeenCalledTimes(1);
  });

  dbTest('keeps a branch with a pull request, then archives after 7 days', async ({ db: raw }) => {
    const client = fakeClient({
      getTaskStatus: vi.fn(async () => 'completed' as const),
      getBranch: vi.fn(async () => ({
        ...IDLE_BRANCH,
        pull_request_url: 'https://github.com/org/repo/pull/7',
      })),
    });
    const c = await terminalLink(raw, client);
    c.at(hours(24));
    await c.poller.checkOnce();
    expect(client.archiveBranch).not.toHaveBeenCalled();
    const kept = await c.read();
    expect(kept).toMatchObject({ cleanup_state: 'kept' });
    expect(kept?.cleanup_reason).toContain('pull request');

    c.at(hours(7 * 24));
    await c.poller.checkOnce();
    expect(client.archiveBranch).toHaveBeenCalledTimes(1);
    expect(await c.read()).toMatchObject({ cleanup_state: 'cleaned' });
  });

  dbTest('retries a failed archive on a later poll', async ({ db: raw }) => {
    const archiveBranch = vi
      .fn<FakeClient['archiveBranch']>()
      .mockRejectedValueOnce(new FederationPeerError('remote_error', 'environment is running'))
      .mockResolvedValue(undefined);
    const client = fakeClient({
      getTaskStatus: vi.fn(async () => 'completed' as const),
      archiveBranch,
    });
    const c = await terminalLink(raw, client);
    c.at(hours(24));
    await c.poller.checkOnce();
    const failed = await c.read();
    expect(failed).toMatchObject({ cleanup_state: 'pending', cleanup_attempts: 1 });
    expect(failed?.cleanup_reason).toContain('environment is running');
    expect(failed?.next_poll_at).toBe(
      new Date(hours(24).getTime() + FEDERATION_CLEANUP_RETRY_BASE_MS).toISOString()
    );

    // Not due again until the back-off elapses.
    c.at(new Date(hours(24).getTime() + 60_000));
    expect(await c.poller.checkOnce()).toBe(0);
    c.at(hours(25));
    await c.poller.checkOnce();
    expect(archiveBranch).toHaveBeenCalledTimes(2);
    expect(await c.read()).toMatchObject({ cleanup_state: 'cleaned', cleanup_attempts: 0 });
  });

  dbTest(
    'marks an already-archived remote branch cleaned without archiving',
    async ({ db: raw }) => {
      const client = fakeClient({
        getTaskStatus: vi.fn(async () => 'completed' as const),
        getBranch: vi.fn(async () => ({ ...IDLE_BRANCH, archived: true })),
      });
      const c = await terminalLink(raw, client);
      c.at(hours(24));
      await c.poller.checkOnce();
      expect(client.archiveBranch).not.toHaveBeenCalled();
      expect(await c.read()).toMatchObject({
        cleanup_state: 'cleaned',
        cleanup_reason: 'already archived on the peer',
      });
    }
  );
});
