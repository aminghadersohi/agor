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
  type FederationLinkStatus,
  type TenantID,
} from '@agor/core/types';
import {
  FederationPeerClient,
  type FederationPeerClientOptions,
  FederationPeerError,
  sanitizeRemoteDetail,
} from './peer-client.js';

/** Poll cadence while a remote Task is live, and the back-off while a peer is unreachable. */
export const FEDERATION_POLL_INTERVAL_MS = 30_000;
export const FEDERATION_UNREACHABLE_BACKOFF_MS = 2 * 60_000;
/** A link stops polling after this long without reaching a terminal remote state. */
export const FEDERATION_POLL_GIVE_UP_MS = 7 * 24 * 60 * 60_000;

export interface FederationLinkPollerOptions {
  /** Static single-tenant deployments read in that tenant's scope; otherwise system discovery. */
  tenantId?: TenantID | string;
  now?: () => Date;
  clientFactory?: (options: FederationPeerClientOptions) => FederationPeerClient;
  intervalMs?: number;
}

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

/**
 * Polling-only status mirror for dispatched remote Sessions. No inbound
 * webhooks: the originating daemon asks the peer. Discovery returns routing
 * identities only; every read and write re-enters the owning tenant's scope.
 */
export class FederationLinkPoller {
  private timer: NodeJS.Timeout | undefined;
  private stopped = true;
  private cursor: string | undefined;

  constructor(
    private readonly db: TenantScopeAwareDatabase,
    private readonly options: FederationLinkPollerOptions = {}
  ) {}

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

    let observed: FederationLinkStatus | { error: Error };
    if (!peer || !apiKey) {
      observed = { error: new FederationPeerError('unreachable', 'Peer is removed or disabled') };
    } else if (!link.remote_task_id) {
      observed = 'unknown';
    } else {
      try {
        const client = (this.options.clientFactory ?? ((o) => new FederationPeerClient(o)))({
          baseUrl: peer.base_url,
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
    await runWithTenantDatabaseTransaction(this.db, tenantId, async (db) => {
      await assertTenantWritable(db, tenantId);
      await new FederationSessionLinkRepository(db).recordPoll(linkId, outcome, now);
    });
    return true;
  }
}
