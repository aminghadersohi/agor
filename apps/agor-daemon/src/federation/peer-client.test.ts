import { describe, expect, it, vi } from 'vitest';
import {
  canonicalRepoIdentity,
  FederationPeerClient,
  FederationPeerError,
  MAX_PEER_RESPONSE_BYTES,
  normalizePeerBaseUrl,
  readBoundedText,
  sanitizeRemoteDetail,
  toLinkStatus,
} from './peer-client';

const KEY = 'agor_sk_peerkey_ABCDEFGHIJKLMNOP';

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
function fakePeer(tools: Record<string, (args: Record<string, unknown>) => Response>) {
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
    if (url.endsWith('/health')) {
      return Response.json({ service: 'agor-daemon', status: 'ok' });
    }
    if (url.endsWith('/federation/capacity')) {
      return Response.json({ cpu_count: 8, running_tasks: 1, loadavg: [1, 1, 1] });
    }
    return new Response('not found', { status: 404 });
  });
  const client = new FederationPeerClient({
    baseUrl: 'http://peer.local:3030/',
    apiKey: KEY,
    fetch,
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
    await client.health();
    await client.capacity();
    await client.getTaskStatus('task-1');
    expect(calls).toHaveLength(3);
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
      baseUrl: 'http://peer',
      apiKey: KEY,
      fetch: async () => new Response('no', { status: 401 }),
    });
    await expect(unauthorized.capacity()).rejects.toMatchObject({ code: 'unauthorized' });
    const down = new FederationPeerClient({
      baseUrl: 'http://peer',
      apiKey: KEY,
      fetch: async () => {
        throw new TypeError('fetch failed');
      },
    });
    await expect(down.health()).rejects.toMatchObject({ code: 'unreachable' });
  });

  it('rejects a /health that is not an Agor daemon', async () => {
    const client = new FederationPeerClient({
      baseUrl: 'http://peer',
      apiKey: KEY,
      fetch: async () => Response.json({ hello: 'world' }),
    });
    await expect(client.health()).rejects.toMatchObject({ code: 'bad_response' });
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
      waitForReady: true,
    });

    const failed = fakePeer({
      agor_branches_create: () =>
        toolResponse({ branch_id: 'b2', _readiness: { outcome: 'failed' } }),
    });
    await expect(
      failed.client.createBranch({ repoId: 'r', boardId: 'b', branchName: 'x' })
    ).rejects.toMatchObject({ code: 'branch_failed' });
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
