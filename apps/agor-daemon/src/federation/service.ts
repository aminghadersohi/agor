import { cpus, freemem, hostname, loadavg, platform, totalmem } from 'node:os';
import {
  countActiveTasks,
  FederationPeerRepository,
  FederationSessionLinkRepository,
  type TenantScopeAwareDatabase,
} from '@agor/core/db';
import { BadRequest, Forbidden, NotFound } from '@agor/core/feathers';
import type {
  AuthenticatedParams,
  Branch,
  FederationCapacity,
  FederationDispatchRequest,
  FederationPeer,
  FederationPeerCreate,
  FederationPeerPatch,
  FederationPeerStatus,
  FederationSessionLink,
  PowerAdmissionStatus,
  Repo,
  SessionID,
  UserID,
} from '@agor/core/types';
import { MAX_FEDERATION_ALTERNATE_URLS } from '@agor/core/types';
import { getSessionUrl } from '@agor/core/utils/url';
import {
  createTenantBoundDataAccess,
  type TenantBoundDataAccess,
} from '../utils/tenant-bound-data-access.js';
import { type FederationAddressBook, sharedFederationAddressBook } from './address-book.js';
import {
  FederationPeerClient,
  type FederationPeerClientOptions,
  FederationPeerError,
  normalizePeerBaseUrl,
  sanitizeRemoteDetail,
} from './peer-client.js';

export type FederationClientFactory = (
  options: FederationPeerClientOptions
) => FederationPeerClient;

/** The slice of the Feathers app dispatch reads the local branch and repo through (caller RBAC). */
export interface FederationLocalReader {
  getBranch(branchId: string, params: AuthenticatedParams): Promise<Branch>;
  getRepo(repoId: string, params: AuthenticatedParams): Promise<Repo>;
}

export interface FederationServiceOptions {
  db: TenantScopeAwareDatabase;
  local: FederationLocalReader;
  powerAdmission: () => PowerAdmissionStatus;
  /**
   * False on multi-tenant deployments: a tenant admin must not be able to make
   * the shared daemon issue requests into its private network. Reads stay open.
   */
  outboundAllowed?: boolean;
  clientFactory?: FederationClientFactory;
  /** Defaults to the process-wide book shared with the link poller. */
  addressBook?: FederationAddressBook;
  now?: () => Date;
}

export const FEDERATION_MULTI_TENANT_DISABLED_MESSAGE =
  'LAN federation is only available on single-tenant (multi_tenancy.mode: static) deployments';

const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
const MAX_PROMPT_BYTES = 64 * 1024;
const PEER_FIELDS = new Set([
  'name',
  'base_url',
  'alternate_base_urls',
  'api_key',
  'ui_url',
  'remote_board_id',
  'enabled',
]);

function requireObject(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new BadRequest('Expected an object body');
  }
  const unknown = Object.keys(data).filter((key) => !PEER_FIELDS.has(key));
  if (unknown.length > 0) throw new BadRequest(`Unknown peer fields: ${unknown.join(', ')}`);
  return data as Record<string, unknown>;
}

function optionalUrl(value: unknown, field: string): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === '') return null;
  if (typeof value !== 'string') throw new BadRequest(`${field} must be a string`);
  try {
    return normalizePeerBaseUrl(value);
  } catch (error) {
    throw new BadRequest(`${field}: ${(error as Error).message}`);
  }
}

/** Normalizes, dedupes and bounds alternates, keeping their order. Blank entries are dropped. */
function alternateUrls(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (value === null) return [];
  if (!Array.isArray(value)) throw new BadRequest('alternate_base_urls must be an array of URLs');
  const urls = value.map((item, index) => optionalUrl(item, `alternate_base_urls[${index}]`));
  return [...new Set(urls.filter((url): url is string => Boolean(url)))];
}

/** Drops alternates equal to the primary, then enforces the cap. */
function finalizeAlternates(alternates: string[], baseUrl: string): string[] {
  const out = alternates.filter((url) => url !== baseUrl);
  if (out.length > MAX_FEDERATION_ALTERNATE_URLS) {
    throw new BadRequest(
      `alternate_base_urls may list at most ${MAX_FEDERATION_ALTERNATE_URLS} addresses`
    );
  }
  return out;
}

/** Validates create (all required) or patch (all optional) peer input. */
export function parsePeerInput(data: unknown, mode: 'create'): FederationPeerCreate;
export function parsePeerInput(data: unknown, mode: 'patch'): FederationPeerPatch;
export function parsePeerInput(
  data: unknown,
  mode: 'create' | 'patch'
): FederationPeerCreate | FederationPeerPatch {
  const body = requireObject(data);
  const out: FederationPeerPatch = {};
  if (body.name !== undefined || mode === 'create') {
    if (typeof body.name !== 'string' || !NAME_PATTERN.test(body.name.trim())) {
      throw new BadRequest(
        'name must be 1-64 letters, digits, spaces, dots, dashes or underscores'
      );
    }
    out.name = body.name.trim();
  }
  if (body.base_url !== undefined || mode === 'create') {
    const baseUrl = optionalUrl(body.base_url, 'base_url');
    if (!baseUrl) throw new BadRequest('base_url is required');
    out.base_url = baseUrl;
  }
  const alternates = alternateUrls(body.alternate_base_urls);
  if (alternates) out.alternate_base_urls = alternates;
  if (body.api_key !== undefined || mode === 'create') {
    if (typeof body.api_key !== 'string' || !/^agor_sk_[A-Za-z0-9_-]{8,}$/.test(body.api_key)) {
      throw new BadRequest('api_key must be an agor_sk_ personal API key from the peer');
    }
    out.api_key = body.api_key;
  }
  const uiUrl = optionalUrl(body.ui_url, 'ui_url');
  if (uiUrl !== undefined) out.ui_url = uiUrl;
  if (body.remote_board_id !== undefined) {
    if (body.remote_board_id !== null && typeof body.remote_board_id !== 'string') {
      throw new BadRequest('remote_board_id must be a string or null');
    }
    out.remote_board_id = (body.remote_board_id as string | null)?.trim() || null;
  }
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new BadRequest('enabled must be a boolean');
    out.enabled = body.enabled;
  }
  return out;
}

function errorStatus(error: unknown, now: Date): FederationPeerStatus {
  if (error instanceof FederationPeerError) {
    return {
      ok: false,
      checked_at: now.toISOString(),
      error_code: error.code,
      error: error.message,
    };
  }
  return {
    ok: false,
    checked_at: now.toISOString(),
    error_code: 'remote_error',
    error: sanitizeRemoteDetail(error instanceof Error ? error.message : String(error)),
  };
}

/** Converts a typed peer failure into a client-facing 400 with a stable code. */
function toBadRequest(error: unknown): never {
  if (error instanceof FederationPeerError) {
    throw new BadRequest(error.message, { code: error.code });
  }
  throw error;
}

/**
 * Peer UI base for one of its addresses. ui_url describes the primary; for an
 * alternate, keep its scheme, port and path but use the alternate's host.
 */
export function peerUiBase(
  peer: Pick<FederationPeer, 'base_url' | 'ui_url'>,
  address: string
): string {
  if (!peer.ui_url) return address;
  if (address === peer.base_url) return peer.ui_url;
  const url = new URL(peer.ui_url);
  url.hostname = new URL(address).hostname;
  return url.toString().replace(/\/+$/, '');
}

export class FederationService {
  private readonly data: TenantBoundDataAccess;
  private readonly clientFactory: FederationClientFactory;
  private readonly addressBook: FederationAddressBook;
  private readonly now: () => Date;

  constructor(private readonly options: FederationServiceOptions) {
    this.data = createTenantBoundDataAccess(options.db);
    this.clientFactory = options.clientFactory ?? ((opts) => new FederationPeerClient(opts));
    this.addressBook = options.addressBook ?? sharedFederationAddressBook;
    this.now = options.now ?? (() => new Date());
  }

  /** Mutates in place: the row carries hidden tenant metadata a copy would lose. */
  private withActiveAddress(peer: FederationPeer): FederationPeer {
    peer.active_base_url = this.addressBook.activeAddress(peer);
    return peer;
  }

  /**
   * Remote Session URL in the peer's UI, built from trusted peer config only,
   * on the address that last worked. Before the first contact after a restart
   * the last Test is the best hint, then the primary.
   */
  private remoteSessionUrl(peer: FederationPeer, sessionId: string): string {
    const tested = peer.last_status?.addresses?.find((item) => item.in_use)?.base_url;
    const address =
      this.addressBook.lastWorkingAddress(peer) ??
      (tested && peer.alternate_base_urls.includes(tested) ? tested : peer.base_url);
    return getSessionUrl(sessionId as SessionID, peerUiBase(peer, address));
  }

  async listPeers(): Promise<FederationPeer[]> {
    const peers = await this.data.read((db) => new FederationPeerRepository(db).findAll());
    return peers.map((peer) => this.withActiveAddress(peer));
  }

  async getPeer(peerId: string): Promise<FederationPeer> {
    const peer = await this.data.read((db) => new FederationPeerRepository(db).findById(peerId));
    if (!peer) throw new NotFound('Federation peer not found');
    return this.withActiveAddress(peer);
  }

  private assertOutboundAllowed(): void {
    if (this.options.outboundAllowed === false) {
      throw new Forbidden(FEDERATION_MULTI_TENANT_DISABLED_MESSAGE);
    }
  }

  async createPeer(data: unknown, params: AuthenticatedParams): Promise<FederationPeer> {
    this.assertOutboundAllowed();
    const input = parsePeerInput(data, 'create');
    const userId = params.user?.user_id as UserID | undefined;
    if (!userId) throw new Forbidden('Authentication required');
    return this.data.write(async (db) => {
      const repo = new FederationPeerRepository(db);
      if (await repo.findByName(input.name)) {
        throw new BadRequest(`A peer named "${input.name}" already exists`);
      }
      return repo.create({
        ...input,
        alternate_base_urls: finalizeAlternates(input.alternate_base_urls ?? [], input.base_url),
        created_by: userId,
      });
    });
  }

  async patchPeer(peerId: string, data: unknown): Promise<FederationPeer> {
    this.assertOutboundAllowed();
    const input = parsePeerInput(data, 'patch');
    const updated = await this.data.write(async (db) => {
      const repo = new FederationPeerRepository(db);
      if (input.name) {
        const clash = await repo.findByName(input.name);
        if (clash && clash.peer_id !== peerId) {
          throw new BadRequest(`A peer named "${input.name}" already exists`);
        }
      }
      if (input.base_url || input.alternate_base_urls) {
        const current = await repo.findById(peerId);
        if (!current) return null;
        input.alternate_base_urls = finalizeAlternates(
          input.alternate_base_urls ?? current.alternate_base_urls,
          input.base_url ?? current.base_url
        );
      }
      return repo.update(peerId, input);
    });
    if (!updated) throw new NotFound('Federation peer not found');
    return this.withActiveAddress(updated);
  }

  async removePeer(peerId: string): Promise<FederationPeer> {
    const peer = await this.getPeer(peerId);
    await this.data.write((db) => new FederationPeerRepository(db).remove(peerId));
    this.addressBook.forget(peerId);
    return peer;
  }

  /** Builds a client for an enabled peer. The decrypted key stays inside the client. */
  async clientFor(peerId: string): Promise<{ peer: FederationPeer; client: FederationPeerClient }> {
    this.assertOutboundAllowed();
    const peer = await this.getPeer(peerId);
    if (!peer.enabled) throw new BadRequest(`Peer "${peer.name}" is disabled`);
    const apiKey = await this.data.read((db) => new FederationPeerRepository(db).getApiKey(peerId));
    if (!apiKey) throw new NotFound('Federation peer not found');
    const addresses = this.addressBook.sourceFor(peer);
    return { peer, client: this.clientFactory({ addresses, apiKey }) };
  }

  /**
   * Probes every configured address, reads capacity from the one in use, records
   * the outcome, and returns it. Never throws on peer failure.
   */
  async testPeer(peerId: string): Promise<FederationPeerStatus> {
    const { peer, client } = await this.clientFor(peerId);
    const probes = await this.addressBook.probeAll(peer);
    let status: FederationPeerStatus;
    try {
      const capacity = await client.capacity();
      status = { ok: true, checked_at: this.now().toISOString(), capacity };
    } catch (error) {
      status = errorStatus(error, this.now());
    }
    const active = this.addressBook.activeAddress(peer);
    status.addresses = probes.map((probe) => ({ ...probe, in_use: probe.base_url === active }));
    await this.data.write((db) => new FederationPeerRepository(db).recordStatus(peerId, status));
    return status;
  }

  /** This host's load. Running-task count is the caller tenant's view. */
  async localCapacity(): Promise<FederationCapacity> {
    const runningTasks = await this.data.read((db) => countActiveTasks(db));
    const [one, five, fifteen] = loadavg();
    const cpuCount = Math.max(1, cpus().length);
    const admission = this.options.powerAdmission();
    return {
      hostname: hostname(),
      platform: platform(),
      cpu_count: cpuCount,
      loadavg: [one, five, fifteen],
      load_per_cpu: Math.round((one / cpuCount) * 100) / 100,
      total_mem_bytes: totalmem(),
      free_mem_bytes: freemem(),
      running_tasks: runningTasks,
      power: { held: admission.held, state: admission.state, reason: admission.reason },
      observed_at: this.now().toISOString(),
    };
  }

  /**
   * Hands one prompt to a peer: match the repo by remote URL, create a branch
   * from the same ref on the peer's target board, start a Session, and record
   * a local link for the status poller. No repo is cloned on the peer.
   */
  async dispatch(data: unknown, params: AuthenticatedParams): Promise<FederationSessionLink> {
    const request = parseDispatchRequest(data);
    const userId = params.user?.user_id as UserID | undefined;
    if (!userId) throw new Forbidden('Authentication required');
    // Caller-scoped reads: dispatch never reveals a branch the caller cannot see.
    const branch = await this.options.local.getBranch(request.branch_id, params);
    const repo = await this.options.local.getRepo(branch.repo_id, params);
    if (!repo.remote_url) {
      throw new BadRequest('The local repository has no remote URL to match on the peer');
    }
    const { peer, client } = await this.clientFor(request.peer_id);
    try {
      const remoteRepo = await client.findRepoByRemoteUrl(repo.remote_url);
      if (!remoteRepo) {
        throw new FederationPeerError(
          'repo_not_found',
          `Peer "${peer.name}" has no repository for ${sanitizeRemoteDetail(repo.remote_url)}; add it on the peer first`
        );
      }
      const boardId = await client.resolveBoardId(peer.remote_board_id);
      const remoteBranch = await client.createBranch({
        repoId: remoteRepo.repo_id,
        boardId,
        branchName: request.remote_branch_name ?? branch.name,
        sourceBranch: request.source_branch ?? branch.ref,
      });
      // Best effort: lets the peer's idle sweep archive this branch even if this
      // origin never comes back to clean it up. Older peers may refuse the update.
      await client
        .markDispatchedBranch(remoteBranch.branch_id, { received_at: this.now().toISOString() })
        .catch(() => console.warn('[federation] dispatch_marker_failed'));
      const remoteSession = await client.createSession({
        branchId: remoteBranch.branch_id,
        prompt: request.prompt,
        title: request.title,
        agenticTool: request.agentic_tool,
      });
      return await this.data.write((db) =>
        new FederationSessionLinkRepository(db).create(
          {
            peer_id: peer.peer_id,
            local_branch_id: branch.branch_id,
            local_board_id: branch.board_id ?? null,
            remote_repo_id: remoteRepo.repo_id,
            remote_branch_id: remoteBranch.branch_id,
            remote_session_id: remoteSession.session_id,
            remote_task_id: remoteSession.task_id,
            remote_url: this.remoteSessionUrl(peer, remoteSession.session_id),
            title: request.title ?? null,
            created_by: userId,
          },
          this.now()
        )
      );
    } catch (error) {
      toBadRequest(error);
    }
  }

  /**
   * Links, each with remote_url rebuilt for the address that last worked.
   * The stored URL is only the address at dispatch time.
   */
  async listLinks(query: Record<string, unknown> = {}): Promise<FederationSessionLink[]> {
    const pick = (key: string) =>
      typeof query[key] === 'string' ? (query[key] as string) : undefined;
    const limit = typeof query.$limit === 'number' ? query.$limit : Number(query.$limit ?? 100);
    const { links, peers } = await this.data.read(async (db) => ({
      links: await new FederationSessionLinkRepository(db).find({
        peerId: pick('peer_id'),
        boardId: pick('local_board_id'),
        branchId: pick('local_branch_id'),
        limit: Number.isFinite(limit) ? limit : 100,
      }),
      peers: await new FederationPeerRepository(db).findAll(),
    }));
    const byId = new Map(peers.map((peer) => [peer.peer_id, peer]));
    for (const link of links) {
      const peer = byId.get(link.peer_id);
      if (peer) link.remote_url = this.remoteSessionUrl(peer, link.remote_session_id);
    }
    return links;
  }
}

const DISPATCH_FIELDS = new Set([
  'peer_id',
  'branch_id',
  'prompt',
  'remote_branch_name',
  'source_branch',
  'title',
  'agentic_tool',
]);

export function parseDispatchRequest(data: unknown): FederationDispatchRequest {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new BadRequest('Expected an object body');
  }
  const body = data as Record<string, unknown>;
  const unknown = Object.keys(body).filter((key) => !DISPATCH_FIELDS.has(key));
  if (unknown.length > 0) throw new BadRequest(`Unknown dispatch fields: ${unknown.join(', ')}`);
  const str = (key: string, required: boolean, max = 200): string | undefined => {
    const value = body[key];
    if (value === undefined || value === null || value === '') {
      if (required) throw new BadRequest(`${key} is required`);
      return undefined;
    }
    if (typeof value !== 'string' || value.length > max) {
      throw new BadRequest(`${key} must be a string of at most ${max} characters`);
    }
    return value.trim();
  };
  const prompt = body.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) throw new BadRequest('prompt is required');
  if (Buffer.byteLength(prompt, 'utf8') > MAX_PROMPT_BYTES) {
    throw new BadRequest('prompt is too large (64 KiB max)');
  }
  return {
    peer_id: str('peer_id', true) as FederationDispatchRequest['peer_id'],
    branch_id: str('branch_id', true) as FederationDispatchRequest['branch_id'],
    prompt,
    remote_branch_name: str('remote_branch_name', false, 100),
    source_branch: str('source_branch', false),
    title: str('title', false),
    agentic_tool: str('agentic_tool', false, 40),
  };
}
