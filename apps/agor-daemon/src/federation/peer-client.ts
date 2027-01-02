import {
  FEDERATION_DISPATCH_CONTEXT_KEY,
  type FederationCapacity,
  type FederationDispatchMarker,
  type FederationErrorCode,
  type FederationLinkStatus,
} from '@agor/core/types';
import {
  MAX_BRANCH_FILESYSTEM_READY_WAIT_TIMEOUT_MS,
  MIN_BRANCH_FILESYSTEM_READY_WAIT_TIMEOUT_MS,
} from '../mcp/branch-filesystem-readiness';

/**
 * Outbound client for one federation peer: another Agor daemon on the LAN.
 *
 * Everything goes through surfaces the peer already exposes to an `agor_sk_`
 * personal API key: `GET /federation/capacity` and MCP `tools/call` on
 * `POST /mcp` (stateless; no session handshake). The key is sent as a bearer
 * header, only to an address the {@link FederationAddressSource} has verified,
 * and never appears in errors, logs, or results.
 */

export class FederationPeerError extends Error {
  constructor(
    readonly code: FederationErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'FederationPeerError';
  }
}

/** The request never reached the peer: no connection was established. */
class FederationConnectionError extends FederationPeerError {}

const CONNECTION_ERROR_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EADDRNOTAVAIL',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/**
 * True only for failures to connect (refused, unreachable, DNS, connect
 * timeout). A reset, a refused redirect, or an overall request timeout may
 * happen after the peer received the request, so they do not count.
 */
export function isConnectionFailure(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Node reports one error per address family when it tried several.
  if (error instanceof AggregateError && error.errors.length > 0) {
    return error.errors.every(isConnectionFailure);
  }
  const { code, syscall } = error as NodeJS.ErrnoException;
  if (code && CONNECTION_ERROR_CODES.has(code)) return syscall !== 'read' && syscall !== 'write';
  return error.cause !== undefined && isConnectionFailure(error.cause);
}

/** Supplies the peer address for each call. See `FederationAddressBook`. */
export interface FederationAddressSource {
  /** A verified address; `fresh` re-checks it immediately before the call. */
  resolve(options?: { fresh?: boolean }): Promise<string>;
  /** Reports that a call to `address` failed without an HTTP response. */
  connectionFailed(address: string): void;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface FederationPeerClientOptions {
  addresses: FederationAddressSource;
  apiKey: string;
  fetch?: FetchLike;
  /** Probe/poll timeout. Branch creation uses {@link branchTimeoutMs}. */
  timeoutMs?: number;
  /**
   * Total budget for creating a peer branch and waiting for it to be ready,
   * across the create call and any follow-up readiness polls.
   */
  branchTimeoutMs?: number;
  /** Session creation runs the peer's prompt admission; slower than a probe. */
  sessionTimeoutMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

/** Headroom between the peer-side readiness wait and our HTTP deadline. */
const READY_WAIT_HTTP_SLACK_MS = 10_000;
const MAX_BRANCH_NAMES = 20;
/** Hard cap on follow-up readiness polls, in case a peer returns early. */
const MAX_READY_POLLS = 50;

type BranchReadiness = { outcome?: string; error?: string; message?: string };

export interface RemoteRepoMatch {
  repo_id: string;
  slug?: string;
  remote_url?: string;
  default_branch?: string;
}

/** What the origin needs to know about a dispatched branch before archiving it. */
export interface RemoteBranchSnapshot {
  /** The peer no longer has this branch (deleted, or never visible to the key). */
  missing: boolean;
  archived: boolean;
  pull_request_url: string | null;
  sessions: Array<{ session_id: string; status: string; last_updated: string | null }>;
}

export interface RemoteTaskSnapshot {
  status: FederationLinkStatus;
  sha_at_start: string | null;
  sha_at_end: string | null;
}

/** Feathers NotFound text as relayed by the peer's MCP tool error. */
function isRemoteNotFound(error: unknown): boolean {
  return (
    error instanceof FederationPeerError &&
    error.code === 'remote_error' &&
    /not found|no record found/i.test(error.message)
  );
}

const MAX_ERROR_DETAIL = 300;
/** Upper bound on any peer response body; a federation reply is a few KiB. */
export const MAX_PEER_RESPONSE_BYTES = 1024 * 1024;

/**
 * Bounded, single-line detail. Strips anything that looks like a personal key
 * and URL userinfo (`https://user:token@host`), which a git remote can carry.
 */
export function sanitizeRemoteDetail(text: string): string {
  return text
    .replace(/agor_sk_[A-Za-z0-9_-]+/g, 'agor_sk_[redacted]')
    .replace(/(\/\/)[^/@\s]+@/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_ERROR_DETAIL);
}

/**
 * Canonical repository identity for matching across hosts: lowercase host plus
 * owner/name path, so `git@github.com:Org/Repo.git` and
 * `https://github.com/org/repo` match. Returns null for unparseable input.
 */
export function canonicalRepoIdentity(url: string | null | undefined): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  let host: string;
  let path: string;
  const scp = trimmed.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/\/)(.+)$/);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const normalizedPath = path
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '');
  if (!host || !normalizedPath) return null;
  return `${host}/${normalizedPath}`.toLowerCase();
}

/**
 * Link-local and cloud instance-metadata endpoints are never federation peers.
 * LAN (RFC 1918) and loopback addresses stay allowed: that is the feature.
 * Hostnames are checked literally; peers are admin-configured, so this is a
 * guard against a mistyped or hostile URL, not a DNS-rebinding defense.
 */
function isForbiddenPeerHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'metadata.google.internal' || host === 'metadata') return true;
  if (/^169\.254\./.test(host)) return true;
  if (/^fe[89ab][0-9a-f]?:/.test(host)) return true;
  if (host === 'fd00:ec2::254') return true;
  // IPv4-mapped IPv6 form of a link-local address.
  if (/^::ffff:(169\.254\.|a9fe:)/.test(host)) return true;
  return false;
}

/** Peer base URL: http(s) origin plus optional path, no credentials/query/fragment. */
export function normalizePeerBaseUrl(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    throw new Error('Peer URL must be an absolute http(s) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('Peer URL must use http or https');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Peer URL must not contain credentials, a query, or a fragment');
  }
  if (isForbiddenPeerHost(parsed.hostname)) {
    throw new Error('Peer URL must not point at a link-local or instance-metadata address');
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, '');
}

/**
 * Reads a peer response body up to {@link MAX_PEER_RESPONSE_BYTES}. The request
 * timeout signal also bounds the read; this bounds memory.
 */
export async function readBoundedText(
  response: Response,
  maxBytes = MAX_PEER_RESPONSE_BYTES
): Promise<string> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new FederationPeerError('bad_response', 'Peer response is too large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new FederationPeerError('bad_response', 'Peer response is too large');
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof FederationPeerError) throw error;
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    throw new FederationPeerError(
      'unreachable',
      timedOut ? 'Peer did not respond in time' : 'Peer response was interrupted'
    );
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonRpcBody(contentType: string | null, body: string): unknown {
  if (contentType?.includes('text/event-stream')) {
    // Streamable HTTP: the response is the last `data:` event carrying a result.
    const events = body
      .split(/\r?\n/)
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trim())
      .filter(Boolean);
    for (let i = events.length - 1; i >= 0; i--) {
      try {
        const parsed = JSON.parse(events[i]) as { result?: unknown; error?: unknown };
        if (parsed.result !== undefined || parsed.error !== undefined) return parsed;
      } catch {
        /* keep scanning */
      }
    }
    throw new FederationPeerError('bad_response', 'Peer returned an empty MCP event stream');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new FederationPeerError('bad_response', 'Peer returned a non-JSON MCP response');
  }
}

/** Peer tools safe to repeat on another address. Any other tool is sent at most once. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'agor_repos_list',
  'agor_boards_list',
  'agor_branches_get',
  'agor_branches_wait_for_ready',
  'agor_tasks_get',
]);

const REMOTE_TASK_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'created',
  'dispatching',
  'running',
  'stopping',
  'awaiting_permission',
  'awaiting_input',
  'timed_out',
  'completed',
  'failed',
  'stopped',
]);

export function toLinkStatus(remoteTaskStatus: unknown): FederationLinkStatus {
  return typeof remoteTaskStatus === 'string' && REMOTE_TASK_STATUSES.has(remoteTaskStatus)
    ? (remoteTaskStatus as FederationLinkStatus)
    : 'unknown';
}

export class FederationPeerClient {
  private readonly addresses: FederationAddressSource;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly branchTimeoutMs: number;
  private readonly sessionTimeoutMs: number;
  private readonly now: () => number;
  private rpcId = 0;

  constructor(options: FederationPeerClientOptions) {
    this.addresses = options.addresses;
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.branchTimeoutMs = options.branchTimeoutMs ?? 180_000;
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Sends one request to the peer's current address. A read that could not
   * connect is retried once if probing finds a different address; anything else
   * is sent at most once, to an address probed immediately beforehand.
   */
  private async request(
    path: string,
    init: RequestInit,
    timeoutMs: number,
    readOnly: boolean
  ): Promise<Response> {
    const address = await this.addresses.resolve({ fresh: !readOnly });
    try {
      return await this.send(address, path, init, timeoutMs);
    } catch (error) {
      if (!readOnly || !(error instanceof FederationConnectionError)) throw error;
      const next = await this.addresses.resolve();
      if (next === address) throw error;
      return this.send(next, path, init, timeoutMs);
    }
  }

  private async send(
    address: string,
    path: string,
    init: RequestInit,
    timeoutMs: number
  ): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${address}${path}`, {
        ...init,
        headers: {
          ...(init.headers as Record<string, string> | undefined),
          Authorization: `Bearer ${this.apiKey}`,
        },
        // A redirect could carry the bearer key to another origin or downgrade
        // to plain http; a peer that redirects is misconfigured.
        redirect: 'error',
        signal: init.signal
          ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
          : AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      // Whatever the cause, check the address again before the next call.
      this.addresses.connectionFailed(address);
      if (isConnectionFailure(error)) {
        throw new FederationConnectionError('unreachable', 'Peer is unreachable');
      }
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new FederationPeerError(
        'unreachable',
        timedOut ? 'Peer did not respond in time' : 'Peer is unreachable'
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new FederationPeerError(
        'unauthorized',
        'Peer rejected the API key (check it is an admin agor_sk_ key on the peer)'
      );
    }
    return response;
  }

  private async getJson(path: string): Promise<unknown> {
    const response = await this.request(
      path,
      { method: 'GET', headers: { Accept: 'application/json' } },
      this.timeoutMs,
      true
    );
    if (!response.ok) {
      throw new FederationPeerError(
        'bad_response',
        `Peer ${path} returned HTTP ${response.status}`
      );
    }
    const text = await readBoundedText(response);
    try {
      return JSON.parse(text);
    } catch {
      throw new FederationPeerError('bad_response', `Peer ${path} returned non-JSON`);
    }
  }

  async capacity(): Promise<FederationCapacity> {
    const body = (await this.getJson('/federation/capacity')) as FederationCapacity;
    if (!body || typeof body !== 'object' || typeof body.cpu_count !== 'number') {
      throw new FederationPeerError(
        'bad_response',
        'Peer capacity response is malformed (is the peer running a federation-capable build?)'
      );
    }
    return body;
  }

  /** One MCP tools/call. Tool-level errors (`isError`) become `remote_error`. */
  async callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
    timeoutMs = this.timeoutMs,
    signal?: AbortSignal
  ): Promise<T> {
    this.rpcId += 1;
    const response = await this.request(
      '/mcp',
      {
        method: 'POST',
        signal,
        headers: {
          Accept: 'application/json, text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: this.rpcId,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      },
      timeoutMs,
      READ_ONLY_TOOLS.has(name)
    );
    const text = await readBoundedText(response);
    if (!response.ok && !text) {
      throw new FederationPeerError('bad_response', `Peer MCP returned HTTP ${response.status}`);
    }
    const envelope = parseJsonRpcBody(response.headers.get('content-type'), text) as {
      error?: { message?: string };
      result?: { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
    };
    if (envelope.error) {
      throw new FederationPeerError(
        'remote_error',
        `${name}: ${sanitizeRemoteDetail(envelope.error.message ?? 'MCP error')}`
      );
    }
    const textContent = envelope.result?.content?.find((item) => item.type === 'text')?.text;
    if (envelope.result?.isError) {
      throw new FederationPeerError(
        'remote_error',
        `${name}: ${sanitizeRemoteDetail(textContent ?? 'tool failed')}`
      );
    }
    if (textContent === undefined) {
      throw new FederationPeerError('bad_response', `${name}: empty tool result`);
    }
    try {
      return JSON.parse(textContent) as T;
    } catch {
      throw new FederationPeerError('bad_response', `${name}: tool result is not JSON`);
    }
  }

  /** Pages the peer's repos (bounded) for one whose remote URL matches. */
  async findRepoByRemoteUrl(remoteUrl: string): Promise<RemoteRepoMatch | null> {
    const wanted = canonicalRepoIdentity(remoteUrl);
    if (!wanted) return null;
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const result = await this.callTool<{
        data?: RemoteRepoMatch[];
        hasMore?: boolean;
        nextOffset?: number;
      }>('agor_repos_list', { limit: 50, offset });
      const match = (result.data ?? []).find(
        (repo) => canonicalRepoIdentity(repo.remote_url) === wanted
      );
      if (match) return match;
      if (!result.hasMore || typeof result.nextOffset !== 'number') return null;
      offset = result.nextOffset;
    }
    return null;
  }

  async resolveBoardId(preferred: string | null | undefined): Promise<string> {
    if (preferred) return preferred;
    const result = await this.callTool<{ data?: Array<{ board_id?: string }> }>(
      'agor_boards_list',
      { limit: 1 }
    );
    const boardId = result.data?.[0]?.board_id;
    if (!boardId) {
      throw new FederationPeerError(
        'board_not_found',
        'Peer has no board to place the branch on; set a target board on the peer'
      );
    }
    return boardId;
  }

  /**
   * Peer-side readiness wait for the remaining budget, leaving HTTP headroom,
   * clamped to what the peer's `waitTimeoutMs` accepts. Null when too little
   * budget is left for a meaningful wait.
   */
  private readyWaitMs(remainingMs: number): number | null {
    const wait = Math.min(
      MAX_BRANCH_FILESYSTEM_READY_WAIT_TIMEOUT_MS,
      remainingMs - READY_WAIT_HTTP_SLACK_MS
    );
    return wait >= MIN_BRANCH_FILESYSTEM_READY_WAIT_TIMEOUT_MS ? wait : null;
  }

  /**
   * Creates the branch and waits for its filesystem within `branchTimeoutMs`.
   * A peer-side wait that times out (big clones outlast one wait) is followed
   * by `agor_branches_wait_for_ready` polls until ready or the budget is spent;
   * terminal outcomes (failed/unavailable) fail immediately.
   */
  async createBranch(input: {
    repoId: string;
    boardId: string;
    branchName: string;
    sourceBranch?: string;
  }): Promise<{ branch_id: string }> {
    const deadline = this.now() + this.branchTimeoutMs;
    const signal = AbortSignal.timeout(this.branchTimeoutMs);
    const toBranchFailed = (error: unknown): never => {
      if (error instanceof FederationPeerError && error.code === 'remote_error') {
        throw new FederationPeerError('branch_failed', error.message);
      }
      throw error;
    };
    type Created = { branch_id?: string; _readiness?: BranchReadiness };
    const create = async (attempt: number, remainingMs: number): Promise<Created> => {
      const branchName = attempt === 1 ? input.branchName : `${input.branchName}-${attempt}`;
      const waitMs = this.readyWaitMs(remainingMs);
      try {
        return await this.callTool<Created>(
          'agor_branches_create',
          {
            ...input,
            branchName,
            // The peer defaults to suffixing LIVE names, which could duplicate a dispatch.
            autoSuffix: false,
            waitForReady: true,
            ...(waitMs !== null ? { waitTimeoutMs: waitMs } : {}),
          },
          remainingMs,
          signal
        );
      } catch (error) {
        // Only this pre-creation rejection proves we can safely issue another create.
        const conflict = `agor_branches_create: An archived branch named '${branchName}' still owns this workspace path. Unarchive it instead of creating a new branch.`;
        if (
          attempt < MAX_BRANCH_NAMES &&
          error instanceof FederationPeerError &&
          error.code === 'remote_error' &&
          error.message === conflict
        ) {
          const left = deadline - this.now();
          if (left > 0) return create(attempt + 1, left);
        }
        return toBranchFailed(error);
      }
    };
    const result = await create(1, this.branchTimeoutMs);
    const branchId = result.branch_id;
    if (!branchId) {
      throw new FederationPeerError('bad_response', 'Peer branch create returned no branch_id');
    }

    let outcome = result._readiness?.outcome;
    for (let poll = 0; outcome === 'timeout' && poll < MAX_READY_POLLS; poll++) {
      const remainingMs = deadline - this.now();
      const waitMs = this.readyWaitMs(remainingMs);
      if (waitMs === null) break;
      const waited = await this.callTool<{ _readiness?: BranchReadiness }>(
        'agor_branches_wait_for_ready',
        { branchId, waitTimeoutMs: waitMs },
        waitMs + READY_WAIT_HTTP_SLACK_MS,
        signal
      ).catch(toBranchFailed);
      outcome = waited._readiness?.outcome;
    }

    if (outcome && outcome !== 'ready') {
      throw new FederationPeerError(
        'branch_failed',
        `Peer branch ${branchId} is not ready (${sanitizeRemoteDetail(outcome)})`
      );
    }
    return { branch_id: branchId };
  }

  async createSession(input: {
    branchId: string;
    prompt: string;
    title?: string;
    agenticTool?: string;
  }): Promise<{ session_id: string; task_id: string | null }> {
    const result = await this.callTool<{
      session?: { session_id?: string };
      taskId?: string;
    }>(
      'agor_sessions_create',
      {
        branchId: input.branchId,
        initialPrompt: input.prompt,
        ...(input.title ? { title: input.title } : {}),
        ...(input.agenticTool ? { agenticTool: input.agenticTool } : {}),
      },
      this.sessionTimeoutMs
    ).catch((error: unknown) => {
      if (error instanceof FederationPeerError && error.code === 'remote_error') {
        throw new FederationPeerError('session_failed', error.message);
      }
      throw error;
    });
    const sessionId = result.session?.session_id;
    if (!sessionId) {
      throw new FederationPeerError('bad_response', 'Peer session create returned no session_id');
    }
    return { session_id: sessionId, task_id: result.taskId ?? null };
  }

  async getTaskStatus(taskId: string): Promise<FederationLinkStatus> {
    const task = await this.callTool<{ status?: unknown }>('agor_tasks_get', { taskId });
    return toLinkStatus(task.status);
  }

  /** Remote Task status plus its start/end commit, used to detect work on the branch. */
  async getTask(taskId: string): Promise<RemoteTaskSnapshot> {
    const task = await this.callTool<{
      status?: unknown;
      git_state?: { sha_at_start?: unknown; sha_at_end?: unknown };
    }>('agor_tasks_get', { taskId });
    const sha = (value: unknown) => (typeof value === 'string' && value ? value : null);
    return {
      status: toLinkStatus(task.status),
      sha_at_start: sha(task.git_state?.sha_at_start),
      sha_at_end: sha(task.git_state?.sha_at_end),
    };
  }

  /** Branch state for cleanup decisions. A branch the peer no longer has is `missing`. */
  async getBranch(branchId: string): Promise<RemoteBranchSnapshot> {
    let branch: {
      archived?: unknown;
      pull_request_url?: unknown;
      sessions?: Array<{ session_id?: unknown; status?: unknown; last_updated?: unknown }>;
    };
    try {
      branch = await this.callTool('agor_branches_get', { branchId });
    } catch (error) {
      if (isRemoteNotFound(error)) {
        return { missing: true, archived: false, pull_request_url: null, sessions: [] };
      }
      throw error;
    }
    return {
      missing: false,
      archived: branch.archived === true,
      pull_request_url:
        typeof branch.pull_request_url === 'string' && branch.pull_request_url
          ? branch.pull_request_url
          : null,
      sessions: (Array.isArray(branch.sessions) ? branch.sessions : [])
        .filter((item) => item && typeof item.session_id === 'string')
        .map((item) => ({
          session_id: item.session_id as string,
          status: typeof item.status === 'string' ? item.status : 'unknown',
          last_updated: typeof item.last_updated === 'string' ? item.last_updated : null,
        })),
    };
  }

  /**
   * Archives the branch on the peer with its default filesystem action: the
   * peer cleans the worktree (its repository cleanup command) when its policy
   * and the key owner's access allow, and preserves the files otherwise. Never
   * a permanent delete.
   */
  async archiveBranch(branchId: string): Promise<void> {
    await this.callTool('agor_branches_archive', { branchId }, this.sessionTimeoutMs);
  }

  /** Marks a branch created for a dispatch so the peer's own idle sweep can archive it. */
  async markDispatchedBranch(branchId: string, marker: FederationDispatchMarker): Promise<void> {
    await this.callTool('agor_branches_update', {
      branchId,
      customContext: { [FEDERATION_DISPATCH_CONTEXT_KEY]: marker },
    });
  }
}
