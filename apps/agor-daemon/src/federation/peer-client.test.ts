import { describe, expect, it, vi } from 'vitest';
import {
  canonicalRepoIdentity,
  FederationPeerClient,
  FederationPeerError,
  isConnectionFailure,
  MAX_PEER_RESPONSE_BYTES,
  normalizePeerBaseUrl,
  readBoundedText,
  sanitizeRemoteDetail,
  toLinkStatus,
} from './peer-client';

const KEY = 'agor_sk_peerkey_ABCDEFGHIJKLMNOP';

/** An address source with no probing, so these tests see only the calls themselves. */
const fixedAddress = (url: string) => ({
  resolve: async () => url,
  connectionFailed: () => {},
});

function toolResponse(payload: unknown, options: { isError?: boolean; sse?: boolean } = {}) {
  const envelope = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      content: [
        { type: 'text', text: typeof payload === 'string' ? payload : JSON.stringify(payload) },
      ],
      ...(options.isError ? { isError: true } : {}),
    },
  };
  if (options.sse) {
    return new Response(`event: message\ndata: ${JSON.stringify(envelope)}\n\n`, {
      headers: { 'content-type': 'text/event-stream' },
    });
  }
  return new Response(JSON.stringify(envelope), {
    headers: { 'content-type': 'application/json' },
  });
}

/** A fake peer: routes MCP tool calls by name and records every request. */
function fakePeer(
  tools: Record<string, (args: Record<string, unknown>) => Response>,
  clientOptions: { branchTimeoutMs?: number; now?: () => number } = {}
) {
  const calls: Array<{ url: string; init?: RequestInit; tool?: string; args?: unknown }> = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/mcp')) {
      const body = JSON.parse(String(init?.body)) as {
        params: { name: string; arguments: Record<string, unknown> };
      };
      calls.push({ url, init, tool: body.params.name, args: body.params.arguments });
      const handler = tools[body.params.name];
      if (!handler) return toolResponse(`Unknown tool ${body.params.name}`, { isError: true });
      return handler(body.params.arguments);
    }
    calls.push({ url, init });
    if (url.endsWith('/federation/capacity')) {
      return Response.json({ cpu_count: 8, running_tasks: 1, loadavg: [1, 1, 1] });
    }
    return new Response('not found', { status: 404 });
  });
  const client = new FederationPeerClient({
    addresses: fixedAddress('http://peer.local:3030'),
    apiKey: KEY,
    fetch,
    ...clientOptions,
  });
  return { client, calls, fetch };
}

describe('canonicalRepoIdentity', () => {
  it('matches ssh and https forms of the same repository', () => {
    const forms = [
      'git@github.com:Org/Repo.git',
      'https://github.com/org/repo',
      'https://github.com/org/repo.git/',
      'ssh://git@github.com/org/repo.git',
      'https://user@github.com/org/repo',
    ];
    expect(new Set(forms.map(canonicalRepoIdentity))).toEqual(new Set(['github.com/org/repo']));
  });

  it('keeps different repositories distinct and rejects junk', () => {
    expect(canonicalRepoIdentity('https://github.com/org/other')).not.toBe(
      canonicalRepoIdentity('https://github.com/org/repo')
    );
    expect(canonicalRepoIdentity('')).toBeNull();
    expect(canonicalRepoIdentity('not a url')).toBeNull();
  });
});

describe('normalizePeerBaseUrl', () => {
  it('strips trailing slashes and keeps an optional path', () => {
    expect(normalizePeerBaseUrl('http://mac-studio.local:3030/')).toBe(
      'http://mac-studio.local:3030'
    );
    expect(normalizePeerBaseUrl('https://host/agor/')).toBe('https://host/agor');
  });

  it('rejects non-http schemes, credentials, queries and fragments', () => {
    expect(() => normalizePeerBaseUrl('ftp://host')).toThrow(/http/);
    expect(() => normalizePeerBaseUrl('http://u:p@host')).toThrow(/credentials/);
    expect(() => normalizePeerBaseUrl('http://host?x=1')).toThrow(/query/);
    expect(() => normalizePeerBaseUrl('relative/path')).toThrow(/absolute/);
  });
});

describe('FederationPeerClient', () => {
  it('sends the key as a bearer header on every call and never in the URL', async () => {
    const { client, calls } = fakePeer({
      agor_tasks_get: () => toolResponse({ status: 'running' }),
    });
    await client.capacity();
    await client.getTaskStatus('task-1');
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url.startsWith('http://peer.local:3030/')).toBe(true);
      expect(call.url).not.toContain(KEY);
      expect((call.init?.headers as Record<string, string> | undefined)?.Authorization).toBe(
        `Bearer ${KEY}`
      );
      // Never follow a redirect that could carry the key elsewhere.
      expect(call.init?.redirect).toBe('error');
    }
  });

  it('parses both JSON and event-stream MCP responses', async () => {
    const json = fakePeer({ agor_tasks_get: () => toolResponse({ status: 'completed' }) });
    expect(await json.client.getTaskStatus('t')).toBe('completed');
    const sse = fakePeer({
      agor_tasks_get: () => toolResponse({ status: 'failed' }, { sse: true }),
    });
    expect(await sse.client.getTaskStatus('t')).toBe('failed');
  });

  it('maps tool errors to remote_error and redacts keys from the detail', async () => {
    const { client } = fakePeer({
      agor_tasks_get: () => toolResponse(`boom with ${KEY} inside`, { isError: true }),
    });
    const error = await client.getTaskStatus('t').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FederationPeerError);
    expect((error as FederationPeerError).code).toBe('remote_error');
    expect((error as Error).message).not.toContain(KEY);
    expect((error as Error).message).toContain('agor_sk_[redacted]');
  });

  it('maps 401/403 to unauthorized and network failure to unreachable', async () => {
    const unauthorized = new FederationPeerClient({
      addresses: fixedAddress('http://peer'),
      apiKey: KEY,
      fetch: async () => new Response('no', { status: 401 }),
    });
    await expect(unauthorized.capacity()).rejects.toMatchObject({ code: 'unauthorized' });
    const down = new FederationPeerClient({
      addresses: fixedAddress('http://peer'),
      apiKey: KEY,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.capacity()).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('pages repos until the remote URL matches', async () => {
    const { client, calls } = fakePeer({
      agor_repos_list: (args) =>
        args.offset === 0
          ? toolResponse({
              data: [{ repo_id: 'r-other', remote_url: 'https://github.com/org/other' }],
              hasMore: true,
              nextOffset: 50,
            })
          : toolResponse({
              data: [{ repo_id: 'r-match', remote_url: 'git@github.com:org/repo.git' }],
              hasMore: false,
            }),
    });
    const match = await client.findRepoByRemoteUrl('https://github.com/org/repo');
    expect(match?.repo_id).toBe('r-match');
    expect(calls.map((c) => c.args)).toEqual([
      { limit: 50, offset: 0 },
      { limit: 50, offset: 50 },
    ]);
  });

  it('returns null when the peer lacks the repository', async () => {
    const { client } = fakePeer({
      agor_repos_list: () => toolResponse({ data: [], hasMore: false }),
    });
    expect(await client.findRepoByRemoteUrl('https://github.com/org/repo')).toBeNull();
  });

  const dispatch = { repoId: 'r', boardId: 'b', branchName: 'work', sourceBranch: 'base' };
  const archived = (name: unknown) =>
    toolResponse(
      `An archived branch named '${name}' still owns this workspace path. Unarchive it instead of creating a new branch.`,
      { isError: true }
    );

  it('suffixes only archived peer names within the original budget', async () => {
    let clock = 0;
    const { client, calls } = fakePeer(
      {
        agor_branches_create: ({ branchName }) => {
          clock += 10000;
          return branchName === 'work-3' ? toolResponse({ branch_id: 'ok' }) : archived(branchName);
        },
      },
      { now: () => clock }
    );
    expect(await client.createBranch(dispatch)).toEqual({ branch_id: 'ok' });
    expect(calls.map((c) => c.args)).toEqual(
      ['work', 'work-2', 'work-3'].map((branchName, i) => ({
        ...dispatch,
        branchName,
        autoSuffix: false,
        waitForReady: true,
        waitTimeoutMs: 170000 - i * 10000,
      }))
    );
  });

  it.each(['live', 'wrong name', 'expired', 'limit'])(
    'stops branch creation: %s',
    async (reason) => {
      let clock = 0;
      const { client, calls } = fakePeer(
        {
          agor_branches_create: ({ branchName }) => {
            if (reason === 'live') return toolResponse('Branch already exists', { isError: true });
            if (reason === 'expired') clock = 180000;
            return archived(reason === 'wrong name' ? 'other' : branchName);
          },
        },
        { now: () => clock }
      );
      await expect(client.createBranch(dispatch)).rejects.toMatchObject({ code: 'branch_failed' });
      expect(calls).toHaveLength(reason === 'limit' ? 20 : 1);
    }
  );

  it('creates a branch with waitForReady and fails when it is not ready', async () => {
    const ready = fakePeer({
      agor_branches_create: () =>
        toolResponse({ branch_id: 'b1', _readiness: { outcome: 'ready' } }),
    });
    expect(
      await ready.client.createBranch({
        repoId: 'r',
        boardId: 'board',
        branchName: 'feat',
        sourceBranch: 'feat',
      })
    ).toEqual({ branch_id: 'b1' });
    expect(ready.calls[0].args).toEqual({
      repoId: 'r',
      boardId: 'board',
      branchName: 'feat',
      sourceBranch: 'feat',
      autoSuffix: false,
      waitForReady: true,
      waitTimeoutMs: 170_000,
    });

    const failed = fakePeer({
      agor_branches_create: () =>
        toolResponse({ branch_id: 'b2', _readiness: { outcome: 'failed' } }),
    });
    await expect(
      failed.client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'x' })
    ).rejects.toMatchObject({ code: 'branch_failed' });
  });

  it('keeps polling wait_for_ready after a peer-side timeout until the branch is ready', async () => {
    let clock = 0;
    const waits: number[] = [];
    const { client, calls } = fakePeer(
      {
        agor_branches_create: () => {
          clock += 45_000;
          return toolResponse({ branch_id: 'b1', _readiness: { outcome: 'timeout' } });
        },
        agor_branches_wait_for_ready: (args) => {
          waits.push(args.waitTimeoutMs as number);
          clock += 20_000;
          return toolResponse({
            branch: { branch_id: 'b1' },
            _readiness: { outcome: waits.length < 2 ? 'timeout' : 'ready' },
          });
        },
      },
      { branchTimeoutMs: 180_000, now: () => clock }
    );
    expect(await client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'big' })).toEqual({
      branch_id: 'b1',
    });
    const pollCalls = calls.filter((call) => call.tool === 'agor_branches_wait_for_ready');
    expect(pollCalls).toHaveLength(2);
    expect(pollCalls[0].args).toEqual({ branchId: 'b1', waitTimeoutMs: 125_000 });
    // Each poll only asks for what is left of the overall budget.
    expect(waits).toEqual([125_000, 105_000]);
  });

  it('fails with timeout once the branch budget is spent', async () => {
    let clock = 0;
    const { client, calls } = fakePeer(
      {
        agor_branches_create: () => {
          clock += 40_000;
          return toolResponse({ branch_id: 'b1', _readiness: { outcome: 'timeout' } });
        },
        agor_branches_wait_for_ready: (args) => {
          clock += args.waitTimeoutMs as number;
          return toolResponse({ branch: { branch_id: 'b1' }, _readiness: { outcome: 'timeout' } });
        },
      },
      { branchTimeoutMs: 60_000, now: () => clock }
    );
    await expect(
      client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'big' })
    ).rejects.toMatchObject({
      code: 'branch_failed',
      message: 'Peer branch b1 is not ready (timeout)',
    });
    const pollCalls = calls.filter((call) => call.tool === 'agor_branches_wait_for_ready');
    expect(pollCalls.map((call) => call.args)).toEqual([{ branchId: 'b1', waitTimeoutMs: 10_000 }]);
  });

  it('fails fast without polling when the peer reports a failed branch', async () => {
    const created = fakePeer({
      agor_branches_create: () =>
        toolResponse({ branch_id: 'b2', _readiness: { outcome: 'failed' } }),
    });
    await expect(
      created.client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'x' })
    ).rejects.toMatchObject({ code: 'branch_failed' });
    expect(created.calls.some((call) => call.tool === 'agor_branches_wait_for_ready')).toBe(false);

    // A failure surfaced by a follow-up poll (tool error) also stops immediately.
    const polled = fakePeer({
      agor_branches_create: () =>
        toolResponse({ branch_id: 'b3', _readiness: { outcome: 'timeout' } }),
      agor_branches_wait_for_ready: () =>
        toolResponse(
          {
            branch: { branch_id: 'b3' },
            _readiness: { outcome: 'failed', message: 'clone failed' },
          },
          { isError: true }
        ),
    });
    await expect(
      polled.client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'x' })
    ).rejects.toMatchObject({ code: 'branch_failed' });
    expect(
      polled.calls.filter((call) => call.tool === 'agor_branches_wait_for_ready')
    ).toHaveLength(1);
  });

  it('starts a session with the prompt and returns the session and task ids', async () => {
    const { client, calls } = fakePeer({
      agor_sessions_create: () =>
        toolResponse({ session: { session_id: 's1' }, taskId: 't1', note: 'ok' }),
    });
    expect(await client.createSession({ branchId: 'b1', prompt: 'do it', title: 'T' })).toEqual({
      session_id: 's1',
      task_id: 't1',
    });
    expect(calls[0].args).toEqual({ branchId: 'b1', initialPrompt: 'do it', title: 'T' });
  });

  it('uses the configured board or falls back to the first peer board', async () => {
    const { client, calls } = fakePeer({
      agor_boards_list: () => toolResponse({ data: [{ board_id: 'first' }] }),
    });
    expect(await client.resolveBoardId('chosen')).toBe('chosen');
    expect(calls).toHaveLength(0);
    expect(await client.resolveBoardId(null)).toBe('first');
    const empty = fakePeer({ agor_boards_list: () => toolResponse({ data: [] }) });
    await expect(empty.client.resolveBoardId(null)).rejects.toMatchObject({
      code: 'board_not_found',
    });
  });
});

describe('FederationPeerClient cleanup calls', () => {
  it('reads branch state and maps a missing branch', async () => {
    const { client } = fakePeer({
      agor_branches_get: (args) =>
        args.branchId === 'gone'
          ? toolResponse("No record found for id 'gone'", { isError: true })
          : toolResponse({
              archived: false,
              pull_request_url: 'https://github.com/org/repo/pull/3',
              sessions: [
                { session_id: 's1', status: 'idle', last_updated: '2026-12-30T00:00:00Z' },
              ],
            }),
    });
    expect(await client.getBranch('b1')).toEqual({
      missing: false,
      archived: false,
      pull_request_url: 'https://github.com/org/repo/pull/3',
      sessions: [{ session_id: 's1', status: 'idle', last_updated: '2026-12-30T00:00:00Z' }],
    });
    expect(await client.getBranch('gone')).toMatchObject({ missing: true });
  });

  it('reads task git state, archives with the peer default, and writes the dispatch marker', async () => {
    const { client, calls } = fakePeer({
      agor_tasks_get: () =>
        toolResponse({ status: 'completed', git_state: { sha_at_start: 'a', sha_at_end: 'b' } }),
      agor_branches_archive: () => toolResponse({ success: true }),
      agor_branches_update: () => toolResponse({ branch: {} }),
    });
    expect(await client.getTask('t1')).toEqual({
      status: 'completed',
      sha_at_start: 'a',
      sha_at_end: 'b',
    });
    await client.archiveBranch('b1');
    await client.markDispatchedBranch('b1', { received_at: '2026-12-30T00:00:00Z' });
    expect(calls.map((call) => [call.tool, call.args])).toEqual([
      ['agor_tasks_get', { taskId: 't1' }],
      // No filesystemAction: the peer cleans when its policy allows, else preserves.
      ['agor_branches_archive', { branchId: 'b1' }],
      [
        'agor_branches_update',
        {
          branchId: 'b1',
          customContext: { federation_dispatch: { received_at: '2026-12-30T00:00:00Z' } },
        },
      ],
    ]);
  });
});

describe('helpers', () => {
  it('maps only known remote task states', () => {
    expect(toLinkStatus('running')).toBe('running');
    expect(toLinkStatus('exploded')).toBe('unknown');
    expect(toLinkStatus(undefined)).toBe('unknown');
  });

  it('bounds remote detail to one short line', () => {
    expect(sanitizeRemoteDetail(`a\n\nb ${'x'.repeat(1000)}`)).toHaveLength(300);
  });

  it('strips URL userinfo such as a token in a git remote', () => {
    expect(
      sanitizeRemoteDetail('no repo for https://x-access-token:ghp_secret@github.com/o/r')
    ).toBe('no repo for https://github.com/o/r');
  });

  it('rejects link-local and instance-metadata peer URLs but allows LAN and loopback', () => {
    for (const url of [
      'http://169.254.169.254/latest',
      'http://[fe80::1]:3030',
      'http://[fd00:ec2::254]',
      'http://metadata.google.internal',
      'http://[::ffff:169.254.169.254]',
    ]) {
      expect(() => normalizePeerBaseUrl(url), url).toThrow(/link-local|metadata/);
    }
    expect(normalizePeerBaseUrl('http://192.168.1.20:3030')).toBe('http://192.168.1.20:3030');
    expect(normalizePeerBaseUrl('http://127.0.0.1:3030')).toBe('http://127.0.0.1:3030');
  });

  it('caps the response body size', async () => {
    const big = new Response('x'.repeat(64), { headers: { 'content-length': '64' } });
    await expect(readBoundedText(big, 32)).rejects.toMatchObject({ code: 'bad_response' });
    const streamed = new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('x'.repeat(40)));
          controller.close();
        },
      })
    );
    await expect(readBoundedText(streamed, 32)).rejects.toThrow(/too large/);
    expect(await readBoundedText(new Response('ok'))).toBe('ok');
    expect(MAX_PEER_RESPONSE_BYTES).toBe(1024 * 1024);
  });
});

describe('isConnectionFailure', () => {
  const failed = (code: string, syscall?: string) =>
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(code), { code, syscall }),
    });

  it('accepts only failures to connect', () => {
    expect(isConnectionFailure(failed('ECONNREFUSED', 'connect'))).toBe(true);
    expect(isConnectionFailure(failed('EHOSTUNREACH', 'connect'))).toBe(true);
    expect(isConnectionFailure(failed('ENOTFOUND', 'getaddrinfo'))).toBe(true);
    expect(isConnectionFailure(failed('UND_ERR_CONNECT_TIMEOUT'))).toBe(true);
    // The peer may already have the request in these cases.
    expect(isConnectionFailure(failed('ETIMEDOUT', 'read'))).toBe(false);
    expect(isConnectionFailure(failed('ECONNRESET', 'read'))).toBe(false);
    expect(isConnectionFailure(failed('UND_ERR_SOCKET'))).toBe(false);
    expect(
      isConnectionFailure(new TypeError('x', { cause: new Error('unexpected redirect') }))
    ).toBe(false);
    expect(isConnectionFailure(new DOMException('slow', 'TimeoutError'))).toBe(false);
  });

  it('requires every address family to have failed to connect', () => {
    const refused = Object.assign(new Error('a'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const reset = Object.assign(new Error('b'), { code: 'ECONNRESET', syscall: 'read' });
    const wrap = (errors: Error[]) =>
      new TypeError('fetch failed', { cause: new AggregateError(errors) });
    expect(isConnectionFailure(wrap([refused, refused]))).toBe(true);
    expect(isConnectionFailure(wrap([refused, reset]))).toBe(false);
  });
});
