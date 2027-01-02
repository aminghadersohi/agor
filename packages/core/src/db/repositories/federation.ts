import type {
  BoardID,
  BranchID,
  FederationCleanupState,
  FederationLinkStatus,
  FederationPeer,
  FederationPeerID,
  FederationPeerStatus,
  FederationSessionLink,
  FederationSessionLinkID,
  UserID,
} from '@agor/core/types';
import { FEDERATION_DISPATCH_CONTEXT_KEY } from '@agor/core/types';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { generateId } from '../../lib/ids';
import type { Database } from '../client';
import {
  deleteFrom,
  insert,
  isPostgresDatabase,
  jsonExtract,
  select,
  update,
} from '../database-wrapper';
import { decryptApiKey, encryptApiKey } from '../encryption';
import {
  branches,
  federationSessionLinks as links,
  federationPeers as peers,
  sessions,
  tasks,
} from '../schema';
import { attachHiddenTenant, currentTenantInsert } from './base';

type PeerRow = typeof peers.$inferSelect;
type LinkRow = typeof links.$inferSelect;

const iso = (value: Date | null | undefined) => (value ? value.toISOString() : null);

function toPeer(row: PeerRow): FederationPeer {
  return attachHiddenTenant(
    {
      peer_id: row.peer_id as FederationPeerID,
      name: row.name,
      base_url: row.base_url,
      alternate_base_urls: row.alternate_base_urls ?? [],
      // Runtime state: the daemon's address book fills this in.
      active_base_url: null,
      ui_url: row.ui_url ?? null,
      remote_board_id: row.remote_board_id ?? null,
      enabled: Boolean(row.enabled),
      api_key_hint: row.api_key_hint ?? null,
      created_by: row.created_by as UserID,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
      last_seen_at: iso(row.last_seen_at),
      last_status: (row.last_status as FederationPeerStatus | null) ?? null,
    },
    row
  );
}

function toLink(row: LinkRow): FederationSessionLink {
  return attachHiddenTenant(
    {
      link_id: row.link_id as FederationSessionLinkID,
      peer_id: row.peer_id as FederationPeerID,
      local_branch_id: (row.local_branch_id as BranchID | null) ?? null,
      local_board_id: (row.local_board_id as BoardID | null) ?? null,
      remote_repo_id: row.remote_repo_id,
      remote_branch_id: row.remote_branch_id,
      remote_session_id: row.remote_session_id,
      remote_task_id: row.remote_task_id ?? null,
      remote_url: row.remote_url,
      title: row.title ?? null,
      status: row.status as FederationLinkStatus,
      last_error: row.last_error ?? null,
      created_by: row.created_by as UserID,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
      last_polled_at: iso(row.last_polled_at),
      next_poll_at: iso(row.next_poll_at),
      terminal_at: iso(row.terminal_at),
      cleanup_state: (row.cleanup_state as FederationCleanupState | null) ?? null,
      cleanup_reason: row.cleanup_reason ?? null,
      cleanup_attempts: Number(row.cleanup_attempts ?? 0),
      cleaned_at: iso(row.cleaned_at),
    },
    row
  );
}

/** Last four characters only; a hint must never let anyone reconstruct the key. */
export function federationApiKeyHint(apiKey: string): string | null {
  return apiKey.length >= 12 ? apiKey.slice(-4) : null;
}

export interface FederationPeerInsert {
  name: string;
  base_url: string;
  alternate_base_urls?: string[];
  api_key: string;
  ui_url?: string | null;
  remote_board_id?: string | null;
  enabled?: boolean;
  created_by: UserID;
}

export interface FederationPeerUpdate {
  name?: string;
  base_url?: string;
  alternate_base_urls?: string[];
  api_key?: string;
  ui_url?: string | null;
  remote_board_id?: string | null;
  enabled?: boolean;
}

/** Tenant-scoped peer registry. Plaintext keys only cross this boundary on write or `getApiKey`. */
export class FederationPeerRepository {
  constructor(private readonly db: Database) {}

  async findAll(): Promise<FederationPeer[]> {
    const rows = await select(this.db).from(peers).orderBy(asc(peers.name)).all();
    return rows.map(toPeer);
  }

  async findById(peerId: string): Promise<FederationPeer | null> {
    const row = await select(this.db).from(peers).where(eq(peers.peer_id, peerId)).one();
    return row ? toPeer(row) : null;
  }

  async findByName(name: string): Promise<FederationPeer | null> {
    const row = await select(this.db).from(peers).where(eq(peers.name, name)).one();
    return row ? toPeer(row) : null;
  }

  /** Decrypts the stored key for an outbound peer call. Callers must never log or return it. */
  async getApiKey(peerId: string): Promise<string | null> {
    const row = await select(this.db, { api_key_encrypted: peers.api_key_encrypted })
      .from(peers)
      .where(eq(peers.peer_id, peerId))
      .one();
    return row ? decryptApiKey(row.api_key_encrypted) : null;
  }

  async create(data: FederationPeerInsert): Promise<FederationPeer> {
    const now = new Date();
    const peerId = generateId();
    await insert(this.db, peers)
      .values({
        ...currentTenantInsert(),
        peer_id: peerId,
        name: data.name,
        base_url: data.base_url,
        alternate_base_urls: data.alternate_base_urls ?? [],
        ui_url: data.ui_url ?? null,
        remote_board_id: data.remote_board_id ?? null,
        api_key_encrypted: encryptApiKey(data.api_key),
        api_key_hint: federationApiKeyHint(data.api_key),
        enabled: data.enabled ?? true,
        created_by: data.created_by,
        created_at: now,
        updated_at: now,
      })
      .run();
    const created = await this.findById(peerId);
    if (!created) throw new Error('Federation peer was not persisted');
    return created;
  }

  async update(peerId: string, data: FederationPeerUpdate): Promise<FederationPeer | null> {
    const set: Record<string, unknown> = { updated_at: new Date() };
    if (data.name !== undefined) set.name = data.name;
    if (data.base_url !== undefined) set.base_url = data.base_url;
    if (data.alternate_base_urls !== undefined) {
      set.alternate_base_urls = data.alternate_base_urls;
    }
    if (data.ui_url !== undefined) set.ui_url = data.ui_url;
    if (data.remote_board_id !== undefined) set.remote_board_id = data.remote_board_id;
    if (data.enabled !== undefined) set.enabled = data.enabled;
    if (data.api_key !== undefined) {
      set.api_key_encrypted = encryptApiKey(data.api_key);
      set.api_key_hint = federationApiKeyHint(data.api_key);
    }
    await update(this.db, peers).set(set).where(eq(peers.peer_id, peerId)).run();
    return this.findById(peerId);
  }

  async recordStatus(peerId: string, status: FederationPeerStatus): Promise<void> {
    await update(this.db, peers)
      .set({
        last_status: status,
        ...(status.ok ? { last_seen_at: new Date(status.checked_at) } : {}),
      })
      .where(eq(peers.peer_id, peerId))
      .run();
  }

  /** Removes the peer and its links; remote Sessions are left untouched on the peer. */
  async remove(peerId: string): Promise<boolean> {
    await deleteFrom(this.db, links).where(eq(links.peer_id, peerId)).run();
    const result = await deleteFrom(this.db, peers).where(eq(peers.peer_id, peerId)).run();
    return result.rowsAffected > 0;
  }
}

export interface FederationSessionLinkInsert {
  peer_id: FederationPeerID;
  local_branch_id: BranchID | null;
  local_board_id: BoardID | null;
  remote_repo_id: string;
  remote_branch_id: string;
  remote_session_id: string;
  remote_task_id: string | null;
  remote_url: string;
  title: string | null;
  created_by: UserID;
}

export interface FederationLinkFindOptions {
  peerId?: string;
  boardId?: string;
  branchId?: string;
  limit?: number;
}

export class FederationSessionLinkRepository {
  constructor(private readonly db: Database) {}

  async create(
    data: FederationSessionLinkInsert,
    now = new Date()
  ): Promise<FederationSessionLink> {
    const linkId = generateId();
    await insert(this.db, links)
      .values({
        ...currentTenantInsert(),
        link_id: linkId,
        ...data,
        status: 'dispatched',
        created_at: now,
        updated_at: now,
        next_poll_at: now,
      })
      .run();
    const created = await this.findById(linkId);
    if (!created) throw new Error('Federation session link was not persisted');
    return created;
  }

  async findById(linkId: string): Promise<FederationSessionLink | null> {
    const row = await select(this.db).from(links).where(eq(links.link_id, linkId)).one();
    return row ? toLink(row) : null;
  }

  async find(options: FederationLinkFindOptions = {}): Promise<FederationSessionLink[]> {
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 100)));
    const rows = await select(this.db)
      .from(links)
      .where(
        and(
          options.peerId ? eq(links.peer_id, options.peerId) : undefined,
          options.boardId ? eq(links.local_board_id, options.boardId) : undefined,
          options.branchId ? eq(links.local_branch_id, options.branchId) : undefined
        )
      )
      .orderBy(desc(links.created_at), desc(links.link_id))
      .limit(limit)
      .all();
    return rows.map(toLink);
  }

  /**
   * Due routing identities only. Under system discovery scope the PostgreSQL
   * policy limits visibility to due rows; the poller re-enters tenant scope.
   */
  async findDueRefs(
    now = new Date(),
    afterLinkId?: string
  ): Promise<Array<{ link_id: string; tenant_id?: string }>> {
    const tenantColumn = (links as unknown as { tenant_id?: unknown }).tenant_id;
    const columns =
      isPostgresDatabase(this.db) && tenantColumn
        ? { link_id: links.link_id, tenant_id: tenantColumn }
        : { link_id: links.link_id };
    return (await select(this.db, columns)
      .from(links)
      .where(
        and(
          isNotNull(links.next_poll_at),
          lte(links.next_poll_at, now),
          afterLinkId ? gt(links.link_id, afterLinkId) : undefined
        )
      )
      .orderBy(asc(links.link_id))
      .limit(25)
      .all()) as Array<{ link_id: string; tenant_id?: string }>;
  }

  async recordPoll(
    linkId: string,
    outcome: {
      status: FederationLinkStatus;
      last_error: string | null;
      next_poll_at: Date | null;
      /** Set once, on the first poll that observes a terminal remote state. */
      terminal_at?: Date;
    },
    now = new Date()
  ): Promise<void> {
    await update(this.db, links)
      .set({
        status: outcome.status,
        last_error: outcome.last_error,
        next_poll_at: outcome.next_poll_at,
        last_polled_at: now,
        updated_at: now,
        ...(outcome.terminal_at
          ? { terminal_at: outcome.terminal_at, cleanup_state: 'pending' }
          : {}),
      })
      .where(eq(links.link_id, linkId))
      .run();
  }

  /** Records one remote-branch cleanup decision for a terminal link. */
  async recordCleanup(
    linkId: string,
    outcome: {
      cleanup_state: FederationCleanupState;
      cleanup_reason: string | null;
      next_poll_at: Date | null;
      cleanup_attempts?: number;
      cleaned_at?: Date;
    },
    now = new Date()
  ): Promise<void> {
    await update(this.db, links)
      .set({
        cleanup_state: outcome.cleanup_state,
        cleanup_reason: outcome.cleanup_reason,
        next_poll_at: outcome.next_poll_at,
        ...(outcome.cleanup_attempts !== undefined
          ? { cleanup_attempts: outcome.cleanup_attempts }
          : {}),
        ...(outcome.cleaned_at ? { cleaned_at: outcome.cleaned_at } : {}),
        updated_at: now,
      })
      .where(eq(links.link_id, linkId))
      .run();
  }
}

/** Task states that occupy an executor on this host right now. */
export const FEDERATION_ACTIVE_TASK_STATUSES = [
  'dispatching',
  'running',
  'stopping',
  'awaiting_permission',
] as const;

/** Count of active Tasks visible in the current (tenant) scope, for capacity reporting. */
export async function countActiveTasks(db: Database): Promise<number> {
  const row = await select(db, { count: sql<number>`count(*)` })
    .from(tasks)
    .where(inArray(tasks.status, [...FEDERATION_ACTIVE_TASK_STATUSES]))
    .one();
  return Number(row?.count ?? 0);
}

/** Session states that mean someone (or an agent) is still working on the branch. */
const FEDERATION_BUSY_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'stopping',
  'awaiting_permission',
  'awaiting_input',
]);

export interface ReceivedDispatchBranchRef {
  branch_id: BranchID;
  created_by: UserID;
  updated_at: Date;
}

/**
 * Peer side: live (unarchived, not being deleted) branches this daemon created
 * for an incoming federation dispatch, identified by the custom_context marker.
 * Current tenant scope only; bounded page ordered by id.
 */
export async function findReceivedDispatchBranchRefs(
  db: Database,
  options: { afterBranchId?: string; limit?: number } = {}
): Promise<ReceivedDispatchBranchRef[]> {
  const marker = jsonExtract(
    db,
    branches.data,
    `custom_context.${FEDERATION_DISPATCH_CONTEXT_KEY}.received_at`
  );
  const rows = await select(db, {
    branch_id: branches.branch_id,
    created_by: branches.created_by,
    updated_at: branches.updated_at,
  })
    .from(branches)
    .where(
      and(
        eq(branches.archived, false),
        isNull(branches.deletion_status),
        sql`${marker} IS NOT NULL`,
        options.afterBranchId ? gt(branches.branch_id, options.afterBranchId) : undefined
      )
    )
    .orderBy(asc(branches.branch_id))
    .limit(Math.max(1, Math.min(100, options.limit ?? 50)))
    .all();
  return rows.map((row: { branch_id: string; created_by: string; updated_at: Date | null }) => ({
    branch_id: row.branch_id as BranchID,
    created_by: row.created_by as UserID,
    updated_at: row.updated_at ?? new Date(0),
  }));
}

/** Whether any unarchived Session on the branch is busy, and its latest Session activity. */
export async function summarizeBranchSessionActivity(
  db: Database,
  branchId: string
): Promise<{ busy: boolean; last_activity_at: Date | null }> {
  const rows = await select(db, { status: sessions.status, updated_at: sessions.updated_at })
    .from(sessions)
    .where(and(eq(sessions.branch_id, branchId), eq(sessions.archived, false)))
    .all();
  let last: Date | null = null;
  let busy = false;
  for (const row of rows as Array<{ status: string; updated_at: Date | null }>) {
    if (FEDERATION_BUSY_SESSION_STATUSES.has(row.status)) busy = true;
    if (row.updated_at && (!last || row.updated_at > last)) last = row.updated_at;
  }
  return { busy, last_activity_at: last };
}
