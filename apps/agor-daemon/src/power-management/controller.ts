import type { ResolvedPowerManagementConfig } from '@agor/core/config';
import { powerManagementSettingsFromResolved } from '@agor/core/config';
import { boundedBackoffDelay } from '@agor/core/coordination';
import {
  StandalonePowerOwner,
  StandalonePowerOwnershipError,
  type TenantScopeAwareDatabase,
  type TenantScopedDatabase,
} from '@agor/core/db';
import type {
  PowerManagementRuntimeSettingsView,
  PowerManagementStatus,
  PowerTaskHold,
  SessionPowerPriority,
} from '@agor/core/types';
import type { DaemonMetrics } from '../metrics/index.js';
import { NOOP_METRICS } from '../metrics/index.js';
import { formatStructuredLog } from '../utils/structured-log.js';
import { PowerPolicyStateMachine, type PowerPolicyTransition } from './state-machine.js';
import type { PowerPolicyClock, PowerSourceProvider } from './types.js';
import { systemPowerPolicyClock } from './types.js';

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async acquire(): Promise<() => void> {
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prior = this.tail;
    this.tail = prior.then(() => current);
    await prior;
    return release;
  }
}

/**
 * Same-process ownership recovery. `reacquire` must only build a new owner when
 * the durable binding still names `previous` (see StandalonePowerOwner.reacquire);
 * a competing daemon's ownership is reported as a permanent failure.
 */
export interface StandalonePowerOwnershipRecovery {
  reacquire(previous: StandalonePowerOwner): Promise<StandalonePowerOwner>;
  /** Liveness probe cadence while owned. */
  checkIntervalMs?: number;
  /** Reacquisition backoff while the server is recovering. */
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  /** Bound on one reacquisition attempt; a late result is closed, never adopted. */
  reacquireTimeoutMs?: number;
  random?: () => number;
}

export type OwnershipSupervisionOutcome = 'owned' | 'reacquired' | 'retrying' | 'blocked' | 'idle';

const DEFAULT_OWNERSHIP_CHECK_INTERVAL_MS = 5_000;
const DEFAULT_OWNERSHIP_RETRY_BASE_DELAY_MS = 1_000;
const DEFAULT_OWNERSHIP_RETRY_MAX_DELAY_MS = 30_000;
const DEFAULT_OWNERSHIP_REACQUIRE_TIMEOUT_MS = 20_000;
/** Shutdown never waits longer than this for a supervision step; late owners close themselves. */
const OWNERSHIP_SHUTDOWN_WAIT_MS = 2_000;

class OwnershipReacquireTimeout extends StandalonePowerOwnershipError {
  constructor() {
    super('unavailable');
  }
}

async function settleWithin(promise: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!promise) return;
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.catch(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, ms);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
}

export type PowerDispatchDecision =
  | { outcome: 'allowed'; wouldHold: boolean }
  | { outcome: 'held'; hold: PowerTaskHold };

export class PowerPolicyController {
  private owner?: StandalonePowerOwner;
  private ownershipRecovery?: StandalonePowerOwnershipRecovery;
  private ownershipTimer?: NodeJS.Timeout;
  private activeOwnershipCheck?: Promise<OwnershipSupervisionOutcome>;
  private ownershipClosed = false;
  private ownershipBlocked = false;
  private ownershipRetryAttempts = 0;
  private notifiedLostOwner?: StandalonePowerOwner;
  private pendingReacquire?: Promise<StandalonePowerOwner>;
  private readonly ownershipLossListeners = new Set<() => void>();
  private stateMachine: PowerPolicyStateMachine;
  private readonly mutex = new AsyncMutex();
  private readonly listeners = new Set<(transition: PowerPolicyTransition) => void>();
  private timer?: NodeJS.Timeout;
  private activePoll?: Promise<void>;
  private stopped = true;
  private draining = false;
  private observation?: PowerManagementStatus['observation'];
  private recoveryPacing = false;
  private nextRecoveryDispatchAt = 0;
  private runtimeSettings: PowerManagementRuntimeSettingsView;

  constructor(
    private config: ResolvedPowerManagementConfig,
    private readonly provider: PowerSourceProvider | null,
    private readonly clock: PowerPolicyClock = systemPowerPolicyClock,
    private readonly metrics: DaemonMetrics = NOOP_METRICS,
    private readonly providerSupported = true,
    runtimeSettings?: PowerManagementRuntimeSettingsView
  ) {
    this.stateMachine = new PowerPolicyStateMachine(config, clock);
    this.runtimeSettings =
      runtimeSettings ??
      ({
        revision: 0,
        source: 'operator_defaults',
        operator_defaults: powerManagementSettingsFromResolved(config),
        can_rollback: false,
      } satisfies PowerManagementRuntimeSettingsView);
  }

  setOwnership(owner: StandalonePowerOwner, recovery?: StandalonePowerOwnershipRecovery): void {
    if (this.owner || !this.stopped)
      throw new Error('Host ownership may only be attached once before controller startup');
    this.owner = owner;
    this.ownershipRecovery = recovery;
    owner.onLost?.(() => this.notifyOwnershipLost(owner));
  }

  /**
   * Notified once per lost authority connection. The owned standalone topology
   * loses it exactly when PostgreSQL restarts or recovers, so the Task runtime
   * reconciler uses this as a database-outage signal for heartbeat grace.
   */
  onOwnershipLost(listener: () => void): () => void {
    this.ownershipLossListeners.add(listener);
    return () => this.ownershipLossListeners.delete(listener);
  }

  /**
   * One supervision step: probe the dedicated authority backend and, when this
   * process lost it (PostgreSQL restart/crash recovery, killed backend), try to
   * reacquire. While lost, admissions keep failing closed exactly as before;
   * running executors and Tasks are never touched here. A competing owner, a
   * foreign host, or a corrupt binding blocks recovery for good (operator restart).
   */
  async superviseOwnershipOnce(): Promise<OwnershipSupervisionOutcome> {
    if (this.activeOwnershipCheck) return this.activeOwnershipCheck;
    const check = this.superviseOwnership().finally(() => {
      this.activeOwnershipCheck = undefined;
    });
    this.activeOwnershipCheck = check;
    return check;
  }

  private async superviseOwnership(): Promise<OwnershipSupervisionOutcome> {
    const recovery = this.ownershipRecovery;
    const lost = this.owner;
    if (!lost || !recovery || this.ownershipClosed || this.stopped) return 'idle';
    if (this.ownershipBlocked) return 'blocked';
    await lost.refresh();
    if (lost.status === 'owned') {
      this.ownershipRetryAttempts = 0;
      return 'owned';
    }
    this.notifyOwnershipLost(lost);
    let next: StandalonePowerOwner;
    try {
      next = await this.reacquireWithin(recovery, lost);
    } catch (error) {
      const failure =
        error instanceof StandalonePowerOwnershipError
          ? error
          : new StandalonePowerOwnershipError('unavailable');
      if (failure.permanent) {
        this.ownershipBlocked = true;
        console.error(
          formatStructuredLog('[power-policy]', {
            event: 'ownership_recovery_blocked',
            reason: failure.reason,
          })
        );
        return 'blocked';
      }
      this.ownershipRetryAttempts += 1;
      console.warn(
        formatStructuredLog('[power-policy]', {
          event: 'ownership_reacquire_failed',
          reason: failure.reason,
          attempt: this.ownershipRetryAttempts,
        })
      );
      return 'retrying';
    }
    // Swap under the admission fence so no claim interleaves with the replacement.
    // Shutdown may begin while this waits on the mutex, so decide only once held.
    const release = await this.mutex.acquire();
    let adopted = false;
    try {
      if (!this.ownershipClosed && !this.stopped && this.owner === lost) {
        this.owner = next;
        adopted = true;
        next.onLost?.(() => this.notifyOwnershipLost(next));
      }
    } finally {
      release();
    }
    if (!adopted) {
      // Shutdown (or another replacement) won the race; never keep a stray owner.
      await next.close().catch(() => undefined);
      return 'idle';
    }
    const attempts = this.ownershipRetryAttempts;
    this.ownershipRetryAttempts = 0;
    console.info(
      formatStructuredLog('[power-policy]', { event: 'ownership_reacquired', attempts })
    );
    return 'reacquired';
  }

  private async reacquireWithin(
    recovery: StandalonePowerOwnershipRecovery,
    lost: StandalonePowerOwner
  ): Promise<StandalonePowerOwner> {
    // At most one attempt is ever outstanding. A timed-out attempt keeps running
    // and the next step awaits that same attempt: a second, overlapping attempt
    // would see the first one's fresh binding as `superseded` and block forever.
    let pending = this.pendingReacquire;
    if (!pending) {
      const attempt = recovery.reacquire(lost);
      pending = attempt;
      this.pendingReacquire = attempt;
      void attempt.then(
        () => undefined,
        () => {
          if (this.pendingReacquire === attempt) this.pendingReacquire = undefined;
        }
      );
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const next = await Promise.race([
        pending,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new OwnershipReacquireTimeout()),
            recovery.reacquireTimeoutMs ?? DEFAULT_OWNERSHIP_REACQUIRE_TIMEOUT_MS
          );
          timer.unref?.();
        }),
      ]);
      // The caller now owns the result: adopt it or close it.
      if (this.pendingReacquire === pending) this.pendingReacquire = undefined;
      return next;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Close whatever an unadopted (timed-out) attempt eventually builds. */
  private abandonPendingReacquire(): void {
    const pending = this.pendingReacquire;
    this.pendingReacquire = undefined;
    void pending?.then(
      (late) => late.close().catch(() => undefined),
      () => undefined
    );
  }

  private notifyOwnershipLost(lost: StandalonePowerOwner): void {
    if (this.notifiedLostOwner === lost) return;
    this.notifiedLostOwner = lost;
    for (const listener of this.ownershipLossListeners) {
      try {
        listener();
      } catch {
        // A listener never decides ownership.
      }
    }
  }

  private scheduleOwnershipCheck(delayMs: number): void {
    if (this.stopped || this.ownershipClosed || !this.ownershipRecovery || !this.owner) return;
    if (this.ownershipTimer) clearTimeout(this.ownershipTimer);
    this.ownershipTimer = setTimeout(() => {
      this.ownershipTimer = undefined;
      void this.superviseOwnershipOnce()
        .catch(() => 'retrying' as const)
        .then((outcome) => {
          if (outcome === 'blocked' || outcome === 'idle') return;
          this.scheduleOwnershipCheck(
            outcome === 'retrying' ? this.ownershipRetryDelay() : this.ownershipCheckInterval()
          );
        });
    }, delayMs);
    this.ownershipTimer.unref?.();
  }

  private ownershipCheckInterval(): number {
    return this.ownershipRecovery?.checkIntervalMs ?? DEFAULT_OWNERSHIP_CHECK_INTERVAL_MS;
  }

  private ownershipRetryDelay(): number {
    const recovery = this.ownershipRecovery;
    return boundedBackoffDelay(
      Math.max(0, this.ownershipRetryAttempts - 1),
      {
        baseDelayMs: recovery?.retryBaseDelayMs ?? DEFAULT_OWNERSHIP_RETRY_BASE_DELAY_MS,
        maxDelayMs: recovery?.retryMaxDelayMs ?? DEFAULT_OWNERSHIP_RETRY_MAX_DELAY_MS,
        jitterRatio: 0.2,
      },
      (recovery?.random ?? Math.random)()
    );
  }

  async assertOwnershipInTransaction(
    db: TenantScopeAwareDatabase | TenantScopedDatabase
  ): Promise<void> {
    await StandalonePowerOwner.assertAdmission(db, this.owner);
  }

  async refreshOwnership(): Promise<void> {
    await this.owner?.refresh();
  }
  async closeOwnership(): Promise<void> {
    this.ownershipClosed = true;
    if (this.ownershipTimer) clearTimeout(this.ownershipTimer);
    this.ownershipTimer = undefined;
    await settleWithin(this.activeOwnershipCheck, OWNERSHIP_SHUTDOWN_WAIT_MS);
    this.abandonPendingReacquire();
    await this.owner?.close();
  }

  /** Load the durable overlay before admission workers or provider polling start. */
  configureBeforeStart(
    config: ResolvedPowerManagementConfig,
    runtimeSettings: PowerManagementRuntimeSettingsView
  ): void {
    if (!this.stopped || this.activePoll || this.timer) {
      throw new Error('Initial power policy configuration must be loaded before controller start');
    }
    this.assertActivationSupported(config);
    this.replaceConfiguration(config, runtimeSettings);
  }

  assertCanApply(config: ResolvedPowerManagementConfig): void {
    this.assertActivationSupported(config);
  }

  /**
   * Hold the same mutex as Task/schedule claims across durable CAS and the
   * in-memory swap. Once the database commit is visible, no admission can
   * observe the old policy in this process.
   */
  async applyRuntimeMutation(
    persist: () => Promise<{
      effective: ResolvedPowerManagementConfig;
      view: PowerManagementRuntimeSettingsView;
    }>
  ): Promise<PowerManagementStatus> {
    const release = await this.mutex.acquire();
    try {
      this.assertOwnerAvailable();
      const next = await persist();
      this.assertActivationSupported(next.effective);
      const previous = this.stateMachine.snapshot();
      this.replaceConfiguration(next.effective, next.view);
      const current = this.stateMachine.snapshot();
      this.publishTransition({
        previous: previous.state,
        current: current.state,
        reason: current.reason,
        status: current,
      });
      return this.status();
    } finally {
      release();
    }
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.draining = false;
    this.schedulePoll(0);
    this.scheduleOwnershipCheck(this.ownershipCheckInterval());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.owner?.stopAdmissions();
    if (this.ownershipTimer) clearTimeout(this.ownershipTimer);
    this.ownershipTimer = undefined;
    // An in-flight reacquisition observes `stopped` under the mutex and closes
    // what it built; shutdown waits only briefly for it.
    await settleWithin(this.activeOwnershipCheck, OWNERSHIP_SHUTDOWN_WAIT_MS);
    this.abandonPendingReacquire();
    if (this.config.mode !== 'off') this.draining = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.provider?.close();
    await this.activePoll;
    if (this.config.mode !== 'off') {
      const release = await this.mutex.acquire();
      release();
    }
  }

  status(): PowerManagementStatus {
    return {
      ...this.stateMachine.snapshot(),
      ...(this.owner ? { ownership: this.owner.status } : {}),
      configuration: powerManagementSettingsFromResolved(this.config),
      provider_supported: this.providerSupported,
      ...(!this.providerSupported
        ? {
            provider_support_reason:
              'Requires macOS, standalone, static tenant, simple local execution without an executor template. PostgreSQL additionally requires operator-provisioned exclusive host ownership.',
          }
        : {}),
      runtime_settings: this.runtimeSettings,
      ...(this.observation ? { observation: { ...this.observation } } : {}),
      recovery_pacing: this.recoveryPacing,
    };
  }

  subscribe(listener: (transition: PowerPolicyTransition) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Scheduler pre-materialization decision; observe never gates. */
  scheduleAdmission(): PowerDispatchDecision {
    return this.decisionFor('normal');
  }

  /** Serialize the scheduler's short occurrence insert against policy transitions. */
  async withScheduleMaterializationPermit<T>(
    materialize: () => Promise<T>
  ): Promise<{ decision: PowerDispatchDecision; value?: T }> {
    const release = await this.mutex.acquire();
    try {
      this.publishTransition(this.stateMachine.evaluateStaleness());
      const decision = this.decisionFor('normal');
      if (decision.outcome === 'held') {
        this.metrics.increment('power.schedule_held', 1, { state: decision.hold.state });
        return { decision };
      }
      return { decision, value: await materialize() };
    } finally {
      release();
    }
  }

  /**
   * The process-local linearization fence. The short durable dispatch claim
   * executes while the same mutex excludes power state transitions.
   */
  async withDispatchPermit<T>(
    priorityInput: SessionPowerPriority | (() => Promise<SessionPowerPriority>),
    claim: () => Promise<T>
  ): Promise<{ decision: PowerDispatchDecision; value?: T }> {
    for (;;) {
      const release = await this.mutex.acquire();
      let delay = 0;
      try {
        this.assertOwnerAvailable();
        if (this.config.mode === 'off') {
          return { decision: { outcome: 'allowed', wouldHold: false }, value: await claim() };
        }
        const priority =
          typeof priorityInput === 'function' ? await priorityInput() : priorityInput;
        this.publishTransition(this.stateMachine.evaluateStaleness());
        const decision = this.decisionFor(priority);
        if (decision.outcome === 'held') {
          this.metrics.increment('power.dispatch_held', 1, {
            state: decision.hold.state,
            priority,
          });
          return { decision };
        }
        const now = this.clock.monotonicMs();
        if (this.recoveryPacing && priority === 'normal' && now < this.nextRecoveryDispatchAt) {
          delay = this.nextRecoveryDispatchAt - now;
        } else {
          if (this.recoveryPacing && priority === 'normal') {
            this.nextRecoveryDispatchAt = now + this.config.recoveryDispatchIntervalMs;
          }
          return { decision, value: await claim() };
        }
      } finally {
        release();
      }
      await this.clock.sleep(delay);
    }
  }

  /** Priority writes share the dispatch fence so stale privilege cannot cross a claim. */
  async withPriorityMutation<T>(mutate: () => Promise<T>): Promise<T> {
    const release = await this.mutex.acquire();
    try {
      this.assertOwnerAvailable();
      return await mutate();
    } finally {
      release();
    }
  }

  /** Queue worker calls this only after a complete empty recovery sweep. */
  markRecoveryQueueDrained(): void {
    this.recoveryPacing = false;
  }

  /** Exposed only to deterministic tests and the poll loop. */
  async ingestForTest(
    observation: Awaited<ReturnType<PowerSourceProvider['read']>>
  ): Promise<void> {
    const release = await this.mutex.acquire();
    try {
      this.recordObservation(observation);
      this.publishTransition(this.stateMachine.ingest(observation));
    } finally {
      release();
    }
  }

  private decisionFor(priority: SessionPowerPriority): PowerDispatchDecision {
    this.assertOwnerAvailable();
    const status = this.stateMachine.snapshot();
    if (this.draining && this.config.mode === 'enforce') {
      return {
        outcome: 'held',
        hold: {
          state: 'unknown',
          reason: 'provider_unavailable',
          would_hold: true,
          held: true,
        },
      };
    }
    const wouldHold =
      status.state === 'critical' ||
      status.state === 'unknown' ||
      status.state === 'recovering' ||
      (priority === 'normal' && status.state === 'conserve');
    const held = this.config.mode === 'enforce' && wouldHold;
    if (!held) return { outcome: 'allowed', wouldHold };
    return {
      outcome: 'held',
      hold: {
        state: status.state,
        reason: status.reason,
        would_hold: true,
        held: true,
      },
    };
  }

  private schedulePoll(delayMs: number): void {
    if (this.stopped || !this.provider) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.activePoll = this.pollOnce().finally(() => {
        this.activePoll = undefined;
        this.schedulePoll(this.config.pollIntervalMs);
      });
    }, delayMs);
    this.timer.unref?.();
  }

  private async pollOnce(): Promise<void> {
    if (this.stopped || !this.provider) return;
    await this.refreshOwnership();
    const observation = await this.provider.read();
    if (this.stopped) return;
    const release = await this.mutex.acquire();
    try {
      this.recordObservation(observation);
      this.publishTransition(this.stateMachine.ingest(observation));
      this.publishTransition(this.stateMachine.evaluateStaleness());
    } finally {
      release();
    }
  }

  private recordObservation(observation: Awaited<ReturnType<PowerSourceProvider['read']>>): void {
    // Rebuild the allowlist: never spread provider data or retain old charge on failure.
    this.observation = {
      condition: observation.condition,
      communication: observation.communication,
      observed_at: this.clock.wallNow().toISOString(),
      ...(observation.communication === 'ok' && observation.condition !== 'unknown'
        ? {
            ...(observation.chargePercent !== undefined
              ? { charge_percent: observation.chargePercent }
              : {}),
            ...(observation.runtimeSeconds !== undefined
              ? { runtime_seconds: observation.runtimeSeconds }
              : {}),
          }
        : {}),
    };
  }

  private publishTransition(transition: PowerPolicyTransition | null): void {
    if (!transition) return;
    if (
      this.config.mode === 'enforce' &&
      transition.previous !== transition.current &&
      transition.current === 'normal'
    ) {
      this.recoveryPacing = true;
      this.nextRecoveryDispatchAt = this.clock.monotonicMs();
    }
    const published = { ...transition, status: this.status() };
    this.metrics.increment('power.policy_transitions', 1, {
      from: published.previous,
      to: published.current,
      reason: published.reason,
    });
    console.info(
      formatStructuredLog('[power-policy]', {
        event: 'transition',
        previous: published.previous,
        current: published.current,
        reason: published.reason,
        mode: published.status.mode,
      })
    );
    for (const listener of this.listeners) listener(published);
  }

  private assertOwnerAvailable(): void {
    if (this.owner?.status === 'lost') throw new StandalonePowerOwnershipError();
  }

  private assertActivationSupported(config: ResolvedPowerManagementConfig): void {
    if (config.mode !== 'off' && !this.providerSupported) {
      throw new Error('Power conservation cannot be activated on this deployment topology');
    }
  }

  private replaceConfiguration(
    config: ResolvedPowerManagementConfig,
    runtimeSettings: PowerManagementRuntimeSettingsView
  ): void {
    this.config = config;
    this.runtimeSettings = runtimeSettings;
    this.provider?.setTimeoutMs?.(config.providerTimeoutMs);
    // A mutable policy change never re-stamps an old sample as fresh (including
    // when the new stale threshold is shorter). Enforce begins UNKNOWN until
    // a fresh poll; online must then satisfy the complete recovery interval.
    this.stateMachine = new PowerPolicyStateMachine(config, this.clock);
    this.draining = false;
    this.recoveryPacing = false;
    this.nextRecoveryDispatchAt = 0;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.stopped && !this.activePoll) this.schedulePoll(0);
  }
}
