import {
  type ResolvedFederationCleanupSettings,
  resolveFederationCleanupSettings,
} from '@agor/core/config';
import {
  assertTenantWritable,
  FederationPeerRepository,
  FederationSessionLinkRepository,
  runWithSystemDatabaseScope,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  runWithTenantDatabaseTransaction,
  type TenantScopeAwareDatabase,
} from '@agor/core/db';
import {
  FEDERATION_TERMINAL_LINK_STATUSES,
  type FederationCleanupState,
  type FederationLinkStatus,
  type FederationSessionLink,
  type TenantID,
} from '@agor/core/types';
import { type FederationAddressBook, sharedFederationAddressBook } from './address-book.js';
import {
  FederationPeerClient,
  type FederationPeerClientOptions,
  FederationPeerError,
  type RemoteBranchSnapshot,
  type RemoteTaskSnapshot,
  sanitizeRemoteDetail,
} from './peer-client.js';

/** Poll cadence while a remote Task is live, and the back-off while a peer is unreachable. */
export const FEDERATION_POLL_INTERVAL_MS = 30_000;
export const FEDERATION_UNREACHABLE_BACKOFF_MS = 2 * 60_000;
/** A link stops polling after this long without reaching a terminal remote state. */
export const FEDERATION_POLL_GIVE_UP_MS = 7 * 24 * 60 * 60_000;

/** Re-check cadence while a remote branch is held or busy. */
export const FEDERATION_CLEANUP_HOLD_RECHECK_MS = 6 * 60 * 60_000;
export const FEDERATION_CLEANUP_BUSY_RECHECK_MS = 60 * 60_000;
/** Cleanup retry back-off: 5 minutes doubling to 6 hours. */
export const FEDERATION_CLEANUP_RETRY_BASE_MS = 5 * 60_000;
export const FEDERATION_CLEANUP_RETRY_MAX_MS = 6 * 60 * 60_000;
/** Cleanup stops retrying this long after the keep window ends. */
export const FEDERATION_CLEANUP_GIVE_UP_AFTER_KEEP_MS = 30 * 24 * 60 * 60_000;
/** Session activity within this long after the Task ended is the dispatch itself settling. */
export const FEDERATION_CLEANUP_ACTIVITY_GRACE_MS = 10 * 60_000;

/** The peer's own idle sweep of branches it received for a dispatch. */
export interface FederationReceivedSweep {
  sweepOnce(now: Date): Promise<unknown>;
}

export interface FederationLinkPollerOptions {
  /** Static single-tenant deployments read in that tenant's scope; otherwise system discovery. */
  tenantId?: TenantID | string;
  now?: () => Date;
  clientFactory?: (options: FederationPeerClientOptions) => FederationPeerClient;
  /** Defaults to the process-wide book shared with the federation routes. */
  addressBook?: FederationAddressBook;
  intervalMs?: number;
  /** Cleanup windows; defaults to `resolveFederationCleanupSettings(undefined)`. */
  cleanup?: ResolvedFederationCleanupSettings;
  /** Runs at most once per {@link receivedSweepIntervalMs} from the poll loop. */
  receivedSweep?: FederationReceivedSweep;
  receivedSweepIntervalMs?: number;
}

export const FEDERATION_RECEIVED_SWEEP_INTERVAL_MS = 60 * 60_000;

export interface FederationPollOutcome {
  status: FederationLinkStatus;
  last_error: string | null;
  next_poll_at: Date | null;
}

/**
 * Pure next-state decision for one poll. Exported for tests; the worker only
 * performs I/O around it.
 */
export function decidePollOutcome(input: {
  now: Date;
  createdAt: Date;
  previous: FederationLinkStatus;
  observed: FederationLinkStatus | { error: FederationPeerError | Error };
}): FederationPollOutcome {
  const expired = input.now.getTime() - input.createdAt.getTime() > FEDERATION_POLL_GIVE_UP_MS;
  if (typeof input.observed === 'object') {
    const error = input.observed.error;
    const code = error instanceof FederationPeerError ? error.code : 'remote_error';
    return {
      // Keep the last known remote state when a single poll fails.
      status: code === 'unreachable' ? 'unreachable' : input.previous,
      last_error: sanitizeRemoteDetail(`${code}: ${error.message}`),
      next_poll_at: expired
        ? null
        : new Date(input.now.getTime() + FEDERATION_UNREACHABLE_BACKOFF_MS),
    };
  }
  const terminal = FEDERATION_TERMINAL_LINK_STATUSES.has(input.observed);
  return {
    status: input.observed,
    last_error: null,
    next_poll_at:
      terminal || expired ? null : new Date(input.now.getTime() + FEDERATION_POLL_INTERVAL_MS),
  };
}

const BUSY_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'running',
  'stopping',
  'awaiting_permission',
  'awaiting_input',
]);

/** Strips the `-dirty` suffix the executor appends for uncommitted changes. */
function cleanSha(sha: string): string {
  return sha.replace(/-dirty$/, '');
}

export interface FederationCleanupDecision {
  /**
   * `wait`: record state and re-check at `next_poll_at`; `archive`: call the
   * peer, then {@link decideArchiveResult}; `cleaned`: nothing left to archive.
   */
  action: 'wait' | 'archive' | 'cleaned';
  cleanup_state: FederationCleanupState;
  cleanup_reason: string | null;
  next_poll_at: Date | null;
  cleanup_attempts?: number;
}

function retryDecision(input: {
  now: Date;
  terminalAt: Date;
  settings: ResolvedFederationCleanupSettings;
  attempts: number;
  error: Error;
}): FederationCleanupDecision {
  const code = input.error instanceof FederationPeerError ? input.error.code : 'remote_error';
  const detail = sanitizeRemoteDetail(`${code}: ${input.error.message}`);
  const attempts = input.attempts + 1;
  const giveUpAt =
    input.terminalAt.getTime() +
    input.settings.remoteKeepMaxMs +
    FEDERATION_CLEANUP_GIVE_UP_AFTER_KEEP_MS;
  if (input.now.getTime() >= giveUpAt) {
    return {
      action: 'wait',
      cleanup_state: 'kept',
      cleanup_reason: sanitizeRemoteDetail(`gave up after repeated errors (${detail})`),
      next_poll_at: null,
      cleanup_attempts: attempts,
    };
  }
  const backoff = Math.min(
    FEDERATION_CLEANUP_RETRY_MAX_MS,
    FEDERATION_CLEANUP_RETRY_BASE_MS * 2 ** Math.min(attempts - 1, 16)
  );
  return {
    action: 'wait',
    cleanup_state: 'pending',
    cleanup_reason: sanitizeRemoteDetail(`retrying (${detail})`),
    next_poll_at: new Date(input.now.getTime() + backoff),
    cleanup_attempts: attempts,
  };
}

/**
 * Pure decision for a terminal link's remote branch. `observed` is absent when
 * the cleanup window has not opened (no peer call is made then).
 *
 * Holds (archive deferred until `remoteKeepMaxMs` after the Task ended): the
 * branch has a pull request URL (the origin cannot see whether it is merged or
 * closed, so it treats it as open), the Task left commits or uncommitted
 * changes, the commit state is unknown, or a peer Session was active after the
 * dispatch finished. A busy Session always defers, with no deadline.
 */
export function decideCleanup(input: {
  now: Date;
  terminalAt: Date;
  settings: ResolvedFederationCleanupSettings;
  attempts: number;
  remoteSessionId: string;
  observed?: { error: Error } | { branch: RemoteBranchSnapshot; task: RemoteTaskSnapshot | null };
}): FederationCleanupDecision {
  const { now, terminalAt, settings } = input;
  const dueAt = terminalAt.getTime() + settings.remoteCleanupAfterMs;
  if (now.getTime() < dueAt || !input.observed) {
    return {
      action: 'wait',
      cleanup_state: 'pending',
      cleanup_reason: 'waiting for the cleanup window',
      next_poll_at: new Date(Math.max(dueAt, now.getTime())),
    };
  }
  if ('error' in input.observed) {
    return retryDecision({ ...input, error: input.observed.error });
  }
  const { branch, task } = input.observed;
  if (branch.missing) {
    return {
      action: 'cleaned',
      cleanup_state: 'cleaned',
      cleanup_reason: 'remote branch no longer exists on the peer',
      next_poll_at: null,
    };
  }
  if (branch.archived) {
    return {
      action: 'cleaned',
      cleanup_state: 'cleaned',
      cleanup_reason: 'already archived on the peer',
      next_poll_at: null,
    };
  }
  if (branch.sessions.some((session) => BUSY_SESSION_STATUSES.has(session.status))) {
    return {
      action: 'wait',
      cleanup_state: 'kept',
      cleanup_reason: 'a session on the remote branch is active',
      next_poll_at: new Date(now.getTime() + FEDERATION_CLEANUP_BUSY_RECHECK_MS),
    };
  }

  const holds: string[] = [];
  if (branch.pull_request_url) holds.push('has a pull request');
  if (!task?.sha_at_start || !task.sha_at_end) {
    holds.push('commit state unknown');
  } else if (task.sha_at_end.endsWith('-dirty')) {
    holds.push('has uncommitted changes');
  } else if (cleanSha(task.sha_at_end) !== cleanSha(task.sha_at_start)) {
    holds.push('has commits beyond its base');
  }
  const activityCutoff = terminalAt.getTime() + FEDERATION_CLEANUP_ACTIVITY_GRACE_MS;
  if (
    branch.sessions.some(
      (session) => session.last_updated && Date.parse(session.last_updated) > activityCutoff
    )
  ) {
    holds.push('peer activity after the dispatch finished');
  }

  const keepUntil = terminalAt.getTime() + settings.remoteKeepMaxMs;
  if (holds.length > 0 && now.getTime() < keepUntil) {
    return {
      action: 'wait',
      cleanup_state: 'kept',
      cleanup_reason: holds.join('; '),
      next_poll_at: new Date(
        Math.min(keepUntil, now.getTime() + FEDERATION_CLEANUP_HOLD_RECHECK_MS)
      ),
    };
  }
  return {
    action: 'archive',
    cleanup_state: 'pending',
    cleanup_reason:
      holds.length > 0 ? `keep window ended (${holds.join('; ')})` : 'cleanup window reached',
    next_poll_at: null,
  };
}

/** Next state after the archive call for an `archive` decision. */
export function decideArchiveResult(input: {
  now: Date;
  terminalAt: Date;
  settings: ResolvedFederationCleanupSettings;
  attempts: number;
  archiveReason: string | null;
  error?: Error;
}): FederationCleanupDecision {
  if (input.error) return retryDecision({ ...input, error: input.error });
  return {
    action: 'cleaned',
    cleanup_state: 'cleaned',
    cleanup_reason: sanitizeRemoteDetail(`archived on the peer: ${input.archiveReason ?? ''}`),
    next_poll_at: null,
    cleanup_attempts: 0,
  };
}

/**
 * Polling-only status mirror for dispatched remote Sessions. No inbound
 * webhooks: the originating daemon asks the peer. Discovery returns routing
 * identities only; every read and write re-enters the owning tenant's scope.
 */
export class FederationLinkPoller {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private cursor: string | undefined;
  private lastReceivedSweepAt = 0;
  private readonly addressBook: FederationAddressBook;
  private readonly cleanup: ResolvedFederationCleanupSettings;

  constructor(
    private readonly db: TenantScopeAwareDatabase,
    private readonly options: FederationLinkPollerOptions = {}
  ) {
    this.addressBook = options.addressBook ?? sharedFederationAddressBook;
    this.cleanup = options.cleanup ?? resolveFederationCleanupSettings(undefined);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.checkOnce()
        .catch(() => console.warn('[federation-link-poller] poll_failed'))
        .finally(() => this.schedule());
    }, this.options.intervalMs ?? FEDERATION_POLL_INTERVAL_MS);
    this.timer.unref();
  }

  /** Polls one page of due links. Returns how many were polled. */
  async checkOnce(): Promise<number> {
    const now = this.options.now?.() ?? new Date();
    await this.maybeSweepReceived(now);
    await this.refreshAddresses();
    const discover = (db: ConstructorParameters<typeof FederationSessionLinkRepository>[0]) =>
      new FederationSessionLinkRepository(db).findDueRefs(now, this.cursor);
    const refs = this.options.tenantId
      ? await runWithTenantDatabaseScope(this.db, this.options.tenantId, discover)
      : await runWithSystemDatabaseScope(this.db, 'Federation link status discovery', discover, {
          capability: 'federation_link_discovery',
        });
    this.cursor = refs.length < 25 ? undefined : refs.at(-1)?.link_id;
    let polled = 0;
    for (const ref of refs) {
      const tenantId = this.options.tenantId ?? ref.tenant_id;
      // Never infer a tenant from anything but the discovered row or static config.
      if (!tenantId) continue;
      try {
        if (await runWithTenantContext(tenantId, () => this.pollOne(ref.link_id, tenantId, now)))
          polled += 1;
      } catch {
        // One tenant's frozen write gate or a transient DB error must not stop the page.
        console.warn('[federation-link-poller] link_poll_failed');
      }
    }
    return polled;
  }

  /**
   * Keeps the address in use current for peers that have alternates, so links
   * to finished Sessions follow a peer that moved even when nothing else calls it.
   * Unauthenticated probes only; static single-tenant only, like all peer calls.
   */
  private async refreshAddresses(): Promise<void> {
    const { tenantId } = this.options;
    if (!tenantId) return;
    try {
      const peers = await runWithTenantDatabaseScope(this.db, tenantId, (db) =>
        new FederationPeerRepository(db).findAll()
      );
      await Promise.allSettled(
        peers
          .filter((peer) => peer.enabled && peer.alternate_base_urls.length > 0)
          .map((peer) => this.addressBook.resolve(peer))
      );
    } catch {
      console.warn('[federation-link-poller] address_refresh_failed');
    }
  }

  /** The peer-side safety net, piggybacking on this loop (no separate schedule). */
  private async maybeSweepReceived(now: Date): Promise<void> {
    const sweep = this.options.receivedSweep;
    if (!sweep) return;
    const interval = this.options.receivedSweepIntervalMs ?? FEDERATION_RECEIVED_SWEEP_INTERVAL_MS;
    if (now.getTime() - this.lastReceivedSweepAt < interval) return;
    this.lastReceivedSweepAt = now.getTime();
    try {
      await sweep.sweepOnce(now);
    } catch {
      console.warn('[federation-link-poller] received_sweep_failed');
    }
  }

  private async pollOne(linkId: string, tenantId: TenantID | string, now: Date): Promise<boolean> {
    // Short tenant unit for the reads; the network call happens outside any unit.
    const loaded = await runWithTenantDatabaseScope(this.db, tenantId, async (db) => {
      const link = await new FederationSessionLinkRepository(db).findById(linkId);
      if (!link) return null;
      const peers = new FederationPeerRepository(db);
      const peer = await peers.findById(link.peer_id);
      const apiKey = peer?.enabled ? await peers.getApiKey(peer.peer_id) : null;
      return { link, peer, apiKey };
    });
    if (!loaded) return false;
    const { link, peer, apiKey } = loaded;
    if (link.cleanup_state === 'cleaned') return false;
    if (link.terminal_at) {
      return this.cleanupOne(
        link,
        peer && apiKey ? { addresses: this.addressBook.sourceFor(peer), apiKey } : null,
        tenantId,
        now
      );
    }

    let observed: FederationLinkStatus | { error: Error };
    if (!peer || !apiKey) {
      observed = { error: new FederationPeerError('unreachable', 'Peer is removed or disabled') };
    } else if (!link.remote_task_id) {
      observed = 'unknown';
    } else {
      try {
        const client = (this.options.clientFactory ?? ((o) => new FederationPeerClient(o)))({
          addresses: this.addressBook.sourceFor(peer),
          apiKey,
        });
        observed = await client.getTaskStatus(link.remote_task_id);
      } catch (error) {
        observed = { error: error instanceof Error ? error : new Error(String(error)) };
      }
    }
    const outcome =
      observed === 'unknown' && !link.remote_task_id
        ? { status: 'unknown' as const, last_error: 'Peer returned no task id', next_poll_at: null }
        : decidePollOutcome({
            now,
            createdAt: new Date(link.created_at),
            previous: link.status,
            observed,
          });
    // First terminal observation: stop status polling and schedule cleanup.
    const terminal = FEDERATION_TERMINAL_LINK_STATUSES.has(outcome.status) && !link.terminal_at;
    const recorded = terminal
      ? {
          ...outcome,
          terminal_at: now,
          next_poll_at: new Date(now.getTime() + this.cleanup.remoteCleanupAfterMs),
        }
      : outcome;
    await runWithTenantDatabaseTransaction(this.db, tenantId, async (db) => {
      await assertTenantWritable(db, tenantId);
      await new FederationSessionLinkRepository(db).recordPoll(linkId, recorded, now);
    });
    return true;
  }

  /**
   * Archives a terminal link's remote branch on the peer once due. Only peer
   * calls; nothing on this machine is deleted. Idempotent: a branch already
   * archived or gone marks the link cleaned.
   */
  private async cleanupOne(
    link: FederationSessionLink,
    peer: FederationPeerClientOptions | null,
    tenantId: TenantID | string,
    now: Date
  ): Promise<boolean> {
    const base = {
      now,
      terminalAt: new Date(link.terminal_at as string),
      settings: this.cleanup,
      attempts: link.cleanup_attempts,
      remoteSessionId: link.remote_session_id,
    };
    let decision = decideCleanup(base);
    if (decision.next_poll_at && decision.next_poll_at.getTime() <= now.getTime()) {
      let observed:
        | { error: Error }
        | { branch: RemoteBranchSnapshot; task: RemoteTaskSnapshot | null };
      let client: FederationPeerClient | null = null;
      if (!peer) {
        observed = { error: new FederationPeerError('unreachable', 'Peer is removed or disabled') };
      } else {
        try {
          client = (this.options.clientFactory ?? ((o) => new FederationPeerClient(o)))(peer);
          const branch = await client.getBranch(link.remote_branch_id);
          const task =
            branch.missing || branch.archived || !link.remote_task_id
              ? null
              : await client.getTask(link.remote_task_id).catch(() => null);
          observed = { branch, task };
        } catch (error) {
          observed = { error: error instanceof Error ? error : new Error(String(error)) };
        }
      }
      decision = decideCleanup({ ...base, observed });
      if (decision.action === 'archive' && client) {
        let error: Error | undefined;
        try {
          await client.archiveBranch(link.remote_branch_id);
        } catch (caught) {
          error = caught instanceof Error ? caught : new Error(String(caught));
        }
        decision = decideArchiveResult({ ...base, archiveReason: decision.cleanup_reason, error });
      }
    }
    const final = decision;
    await runWithTenantDatabaseTransaction(this.db, tenantId, async (db) => {
      await assertTenantWritable(db, tenantId);
      await new FederationSessionLinkRepository(db).recordCleanup(
        link.link_id,
        {
          cleanup_state: final.cleanup_state,
          cleanup_reason: final.cleanup_reason,
          next_poll_at: final.next_poll_at,
          cleanup_attempts: final.cleanup_attempts,
          ...(final.action === 'cleaned' ? { cleaned_at: now } : {}),
        },
        now
      );
    });
    return true;
  }
}
