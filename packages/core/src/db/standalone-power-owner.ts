import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import type { Database } from './client';
import { isPostgresDatabase, rawRows } from './database-wrapper';
import { AppVariableRepository } from './repositories/app-variables';
import * as schema from './schema.postgres';
import {
  getCurrentTenantDatabaseScope,
  requireCurrentTenantId,
  runWithTenantContext,
} from './tenant-scope';

// Two-key advisory lock family; tenant hash collisions only cause safe refusal.
export const STANDALONE_POWER_OWNER_LOCK_FAMILY = 0x41475057;
export const STANDALONE_POWER_OWNER_NAMESPACE = 'standalone_power_owner';
export const STANDALONE_POWER_OWNER_KEY = 'binding';
const REFRESH_TIMEOUT_MS = 5_000;
/** Below the daemon's per-step reacquire bound, so a step observes the settlement. */
const REACQUIRE_DEADLINE_MS = 15_000;
interface Binding {
  version: 1;
  host: string;
  boot: string;
  pid: number;
  backendStarted: string;
}

/**
 * Why ownership is unavailable. The message never varies (it must not leak the
 * private binding); the reason only tells the in-process recovery loop whether
 * waiting can help.
 * - `unavailable`: the authority connection or server failed (e.g. PostgreSQL
 *   crash recovery). Transient.
 * - `busy`: the EXCLUSIVE acquisition lock is held right now (a live owner, an
 *   in-flight admission, or a racing acquirer). Transient for reacquisition
 *   only while the durable binding still names this process's own boot.
 * - `superseded`: the durable binding names a different boot. Another daemon
 *   took ownership; this process must never take it back. Permanent.
 * - `foreign_host`, `corrupt`, `privileged`: configuration faults. Permanent.
 */
export type StandalonePowerOwnershipFailure =
  | 'unavailable'
  | 'busy'
  | 'superseded'
  | 'foreign_host'
  | 'corrupt'
  | 'privileged';

export class StandalonePowerOwnershipError extends Error {
  constructor(readonly reason: StandalonePowerOwnershipFailure = 'unavailable') {
    super(
      'Standalone PostgreSQL ownership unavailable. New admissions and policy changes are blocked, including Off. Stop competing daemons and restart only on the bound host.'
    );
    this.name = 'StandalonePowerOwnershipError';
  }

  /** Waiting cannot help: the recovery loop must stay blocked until an operator restarts. */
  get permanent(): boolean {
    return this.reason !== 'unavailable' && this.reason !== 'busy';
  }
}

function parseBinding(raw: string | null): Binding | null {
  if (raw === null) return null;
  try {
    const value = JSON.parse(raw) as Binding;
    if (
      value.version !== 1 ||
      typeof value.host !== 'string' ||
      typeof value.boot !== 'string' ||
      !Number.isSafeInteger(value.pid) ||
      typeof value.backendStarted !== 'string'
    ) {
      throw new StandalonePowerOwnershipError('corrupt');
    }
    return value;
  } catch {
    // Never expose a malformed private binding in a parser or database error.
    throw new StandalonePowerOwnershipError('corrupt');
  }
}

/**
 * One dedicated, reserved backend holds a SHARED session advisory lock. Acquisition
 * needs the EXCLUSIVE lock, so it cannot replace an owner or overtake an admission.
 * Each actual admission transaction takes a SHARED transaction lock and validates
 * the durable boot binding AND the dedicated backend's still-granted session lock.
 * The admission's lock survives owner disconnect until commit/rollback. Replacement
 * cannot pass it. No lease, timer, pool checkout, or process-local mutex is authority.
 *
 * Binding is tenant-owned (forced RLS app_variables); the hashed host identity is
 * operator-provisioned and must never be copied to another machine. Boot/PID/host
 * are private, not telemetry. Disconnect is fail-closed; an instance never revives.
 *
 * `reacquire` builds a NEW instance after the same process lost its connection
 * (e.g. PostgreSQL crash recovery on the bound host). It goes through the same
 * EXCLUSIVE acquisition and additionally requires the durable binding to name a
 * boot this ownership chain wrote, so a daemon that took ownership in between is
 * never displaced (`superseded`, permanent).
 */
class OwnershipProbeTimeout extends Error {}

export class StandalonePowerOwner {
  private lost = false;
  private probeTimeouts = 0;
  private readonly lostListeners = new Set<() => void>();
  private constructor(
    private readonly client: ReturnType<typeof postgres>,
    private readonly connection: Awaited<ReturnType<ReturnType<typeof postgres>['reserve']>>,
    readonly tenantId: string,
    private readonly binding: Binding,
    /**
     * Every boot this ownership chain (one acquire plus its reacquisitions)
     * ever wrote, including attempts interrupted after their commit landed.
     * Process-local and never persisted; a separate acquire starts a new chain.
     */
    private readonly lineage: Set<string>
  ) {}

  get status(): 'owned' | 'lost' {
    return this.lost ? 'lost' : 'owned';
  }

  static async acquire(
    url: string,
    tenantId: string,
    hostId: string
  ): Promise<StandalonePowerOwner> {
    return StandalonePowerOwner.acquireBinding(url, tenantId, hostId, new Set());
  }

  /**
   * Same-process recovery after the authority connection was lost. Closes the
   * lost instance first (releasing any lock its backend may still hold), then
   * acquires a fresh boot only if the durable binding is still this chain's.
   */
  static async reacquire(
    url: string,
    hostId: string,
    previous: StandalonePowerOwner,
    options: { deadlineMs?: number } = {}
  ): Promise<StandalonePowerOwner> {
    await previous.close();
    return StandalonePowerOwner.acquireBinding(
      url,
      previous.tenantId,
      hostId,
      previous.lineage,
      true,
      options.deadlineMs ?? REACQUIRE_DEADLINE_MS
    );
  }

  private static async acquireBinding(
    url: string,
    tenantId: string,
    hostId: string,
    lineage: Set<string>,
    continuing = false,
    deadlineMs?: number
  ): Promise<StandalonePowerOwner> {
    // The only connection is the reserved authority backend. postgres.js never
    // settles a query issued on a reserved connection after its socket closed,
    // so the close event itself is the loss signal (server restart, crash
    // recovery, terminated backend); refresh() never has to probe a dead socket.
    let built: StandalonePowerOwner | undefined;
    let closed = false;
    // Every attempt must settle. postgres.js never settles a query issued on a
    // reserved connection whose socket closed mid-acquisition (e.g. PostgreSQL
    // restarting between two statements), and a half-open socket never closes.
    // Reacquisition is additionally bounded so the caller can safely keep a
    // single outstanding attempt.
    let rejectInterrupted!: (error: Error) => void;
    const interrupted = new Promise<never>((_, reject) => {
      rejectInterrupted = reject;
    });
    interrupted.catch(() => undefined);
    const client = postgres(url, {
      max: 1,
      idle_timeout: 0,
      max_lifetime: 0,
      prepare: false,
      connection: { statement_timeout: 10000, idle_in_transaction_session_timeout: 15000 },
      onclose: () => {
        closed = true;
        rejectInterrupted(new StandalonePowerOwnershipError('unavailable'));
        built?.markLost();
      },
    });
    let deadline: NodeJS.Timeout | undefined;
    if (deadlineMs !== undefined) {
      deadline = setTimeout(
        () => rejectInterrupted(new StandalonePowerOwnershipError('unavailable')),
        deadlineMs
      );
      deadline.unref?.();
    }
    const attempt = StandalonePowerOwner.runAcquisition(
      client,
      tenantId,
      hostId,
      lineage,
      continuing,
      (owner) => {
        built = owner;
        if (closed) owner.markLost();
      }
    );
    // If interruption wins, the abandoned attempt may still settle later.
    attempt.catch(() => undefined);
    try {
      return await Promise.race([attempt, interrupted]);
    } catch (error) {
      await client.end({ timeout: 0 });
      throw error instanceof StandalonePowerOwnershipError
        ? error
        : new StandalonePowerOwnershipError('unavailable');
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  private static async runAcquisition(
    client: ReturnType<typeof postgres>,
    tenantId: string,
    hostId: string,
    lineage: Set<string>,
    continuing: boolean,
    onBuilt: (owner: StandalonePowerOwner) => void
  ): Promise<StandalonePowerOwner> {
    {
      const connection = await client.reserve();
      const [role] =
        await connection`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
      if (role.rolsuper || role.rolbypassrls) throw new StandalonePowerOwnershipError('privileged');
      await connection`BEGIN`;
      await connection`SELECT set_config('agor.tenant_id', ${tenantId}, true)`;
      const [lock] =
        await connection`SELECT pg_try_advisory_lock(${STANDALONE_POWER_OWNER_LOCK_FAMILY}, hashtext(${tenantId})) AS acquired, pg_backend_pid() AS pid,
        (SELECT backend_start::text FROM pg_stat_activity WHERE pid = pg_backend_pid()) AS started`;
      // postgres.js ReservedSql omits options; Drizzle needs the parent type codecs.
      // Queries still execute exclusively through the reserved backend, never the pool.
      const db = drizzle(Object.assign(connection, { options: client.options }), { schema });
      const repository = new AppVariableRepository(db as Database);
      const readBinding = async () =>
        parseBinding(
          await repository.getPlain(STANDALONE_POWER_OWNER_NAMESPACE, STANDALONE_POWER_OWNER_KEY)
        );
      // Reacquisition only continues a durable binding this chain wrote. Any
      // other boot means another daemon (or another acquire) took ownership.
      const assertStillOurs = (previous: Binding | null) => {
        if (continuing && (!previous || !lineage.has(previous.boot))) {
          throw new StandalonePowerOwnershipError('superseded');
        }
      };
      if (!lock.acquired || typeof lock.started !== 'string') {
        // A read needs no lock: a live competitor that re-bound ownership is
        // reported as superseded at once instead of looking transiently busy.
        if (continuing)
          await runWithTenantContext(tenantId, async () => assertStillOurs(await readBinding()));
        throw new StandalonePowerOwnershipError('busy');
      }
      const owner = await runWithTenantContext(tenantId, async () => {
        const previous = await readBinding();
        const host = createHash('sha256').update(hostId.toLowerCase()).digest('hex');
        if (previous && previous.host !== host)
          throw new StandalonePowerOwnershipError('foreign_host');
        assertStillOurs(previous);
        const binding: Binding = {
          version: 1,
          host,
          boot: randomUUID(),
          pid: Number(lock.pid),
          backendStarted: String(lock.started),
        };
        // Recorded before the write: if this attempt is interrupted after its
        // COMMIT lands, the next attempt must still recognize the binding.
        lineage.add(binding.boot);
        await repository.set({
          namespace: STANDALONE_POWER_OWNER_NAMESPACE,
          key: STANDALONE_POWER_OWNER_KEY,
          value: JSON.stringify(binding),
          content_type: 'application/json',
        });
        await connection`SELECT pg_advisory_lock_shared(${STANDALONE_POWER_OWNER_LOCK_FAMILY}, hashtext(${tenantId}))`;
        await connection`COMMIT`;
        await connection`SELECT pg_advisory_unlock(${STANDALONE_POWER_OWNER_LOCK_FAMILY}, hashtext(${tenantId}))`;
        return new StandalonePowerOwner(client, connection, tenantId, binding, lineage);
      });
      onBuilt(owner);
      return owner;
    }
  }

  /**
   * Notified once when the authority connection closes (server restart, crash
   * recovery, terminated backend). Advisory only: admissions never trust it.
   */
  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  private markLost(): void {
    if (this.lost) return;
    this.lost = true;
    for (const listener of this.lostListeners) {
      try {
        listener();
      } catch {
        // A listener never decides ownership.
      }
    }
  }

  stopAdmissions(): void {
    this.lost = true;
  }

  /** Close only the authority connection, never an executor or a Task. Never revives this instance. */
  async close(): Promise<void> {
    this.lost = true;
    await this.client.end({ timeout: 0 });
  }

  /** Read-only liveness refresh for the UI. Actual admission never trusts this cache. */
  async refresh(): Promise<void> {
    if (this.lost) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      // Bounded: an unresponsive authority backend is as unusable as a dead one.
      const probe = this.connection`SELECT pg_backend_pid() AS pid`;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new OwnershipProbeTimeout()), REFRESH_TIMEOUT_MS);
        timer.unref?.();
      });
      const [row] = await Promise.race([probe, timeout]);
      this.probeTimeouts = 0;
      if (Number(row.pid) !== this.binding.pid) this.lost = true;
    } catch (error) {
      // A closed socket is reported by onclose; an error is loss. One slow probe
      // (e.g. a checkpoint stall) is not: give up a healthy lock only on a repeat.
      if (!(error instanceof OwnershipProbeTimeout) || ++this.probeTimeouts >= 2) this.lost = true;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  static async assertAdmission(db: Database, owner?: StandalonePowerOwner): Promise<void> {
    if (!isPostgresDatabase(db)) return;
    const tenantId = requireCurrentTenantId();
    // Never permit a check whose lock disappears before the actual mutation.
    const scope = getCurrentTenantDatabaseScope();
    if (scope?.kind !== 'tenant' || !scope.transactionActive)
      throw new StandalonePowerOwnershipError();
    db = scope.db; // Bind the lock to the actual tenant transaction, never another pool checkout.
    if (!isPostgresDatabase(db)) throw new StandalonePowerOwnershipError();
    await db.execute(
      sql`SELECT pg_advisory_xact_lock_shared(${STANDALONE_POWER_OWNER_LOCK_FAMILY}, hashtext(${tenantId}))`
    );
    const binding = parseBinding(
      await new AppVariableRepository(db).getPlain(
        STANDALONE_POWER_OWNER_NAMESPACE,
        STANDALONE_POWER_OWNER_KEY
      )
    );
    if (!binding && !owner) return; // Explicitly unbound existing PostgreSQL topology.
    if (
      !binding ||
      !owner ||
      owner.lost ||
      owner.tenantId !== tenantId ||
      binding.boot !== owner.binding.boot ||
      binding.pid !== owner.binding.pid ||
      binding.backendStarted !== owner.binding.backendStarted ||
      binding.host !== owner.binding.host
    ) {
      throw new StandalonePowerOwnershipError();
    }
    const rows = rawRows<{ alive: boolean }>(
      await db.execute(sql`
      SELECT EXISTS (SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = ${STANDALONE_POWER_OWNER_LOCK_FAMILY}::oid AND objid = (hashtext(${tenantId})::bigint & 4294967295)::oid
          AND objsubid = 2 AND mode = 'ShareLock' AND granted AND l.pid = ${binding.pid}
          AND a.backend_start = ${binding.backendStarted}::timestamptz) AS alive`)
    );
    if (rows[0]?.alive !== true) {
      owner.lost = true;
      throw new StandalonePowerOwnershipError();
    }
  }
}
