import { getCurrentTenantId } from '@agor/core/db';
import { TaskStatus } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';

const requestTermination = vi.hoisted(() => vi.fn());
vi.mock('../termination-coordinator.js', () => ({
  requestExecutorTermination: requestTermination,
}));

import { TaskRuntimeReconciler } from './task-runtime-reconciler.js';

describe('remote pre-connect startup policy', () => {
  it.each([false, true])(
    'warns without automatic containment even with a cleanup helper (%s)',
    async (configured) => {
      requestTermination.mockClear();
      const task = {
        task_id: 'task-a',
        session_id: 'session-a',
        status: TaskStatus.DISPATCHING,
        executor_mode: 'templated',
      };
      const warning = vi.fn().mockResolvedValue(task);
      const get = vi.fn(async () => {
        expect(getCurrentTenantId()).toBe('tenant-a');
        return task;
      });
      const reconciler = new TaskRuntimeReconciler({
        app: {
          get: () => ({
            execution: { executor_cleanup_command_template: configured ? 'helper' : undefined },
          }),
          service: () => ({ get, recordExecutorStartupWarning: warning }),
        } as never,
        db: {} as never,
        config: { interval_ms: 1000 } as never,
        workIdentity: { instanceId: 'test', bootId: 'test' },
      });
      // Bounded routing fixture: discovery already proved the startup deadline.
      Reflect.set(reconciler, 'discoverCandidates', async () => [
        {
          task_id: task.task_id,
          tenant_id: 'tenant-a',
          kind: 'dispatch_timeout',
        },
      ]);
      Reflect.set(
        reconciler,
        'runInFreshTenantWriteDatabase',
        async (tenant: string, work: () => Promise<unknown>) => {
          expect(tenant).toBe('tenant-a');
          expect(getCurrentTenantId()).toBe(tenant);
          return work();
        }
      );
      expect(await reconciler.checkOnce()).toMatchObject({ processed: 1, failures: 0 });
      expect(warning).toHaveBeenCalledWith(
        task.task_id,
        expect.stringContaining('still waiting'),
        expect.objectContaining({ tenant: expect.objectContaining({ tenant_id: 'tenant-a' }) })
      );
      expect(requestTermination).not.toHaveBeenCalled();
    }
  );
});

describe('database outage heartbeat grace', () => {
  // postgres.js PostgresError shape for 57P03 cannot_connect_now (crash recovery).
  const recoveryModeError = () =>
    Object.assign(new Error('the database system is in recovery mode'), { code: '57P03' });
  function reconcilerWithClock(staleAfterMs = 30_000) {
    let nowMs = Date.UTC(2026, 11, 30, 17, 28);
    const reconciler = new TaskRuntimeReconciler({
      app: { get: () => ({}), service: () => ({}) } as never,
      db: {} as never,
      config: { enabled: true, interval_ms: 10_000, stale_after_ms: staleAfterMs } as never,
      workIdentity: { instanceId: 'test', bootId: 'test' },
      now: () => new Date(nowMs),
    });
    const suspended: boolean[] = [];
    let failing: Error | false = false;
    Reflect.set(reconciler, 'discoverCandidates', async (suspendHeartbeat: boolean) => {
      if (failing) throw failing;
      suspended.push(suspendHeartbeat);
      return [];
    });
    return {
      reconciler,
      suspended,
      advance: (ms: number) => {
        nowMs += ms;
      },
      setFailing: (value: boolean | Error) => {
        failing = value === true ? recoveryModeError() : value;
      },
    };
  }

  it('scans stale heartbeats normally when the database never failed', async () => {
    const { reconciler, suspended, advance } = reconcilerWithClock();
    await reconciler.checkOnce();
    advance(10_000);
    await reconciler.checkOnce();
    expect(suspended).toEqual([false, false]);
  });

  it('gives live executors one full stale window after the database recovers', async () => {
    const { reconciler, suspended, advance, setFailing } = reconcilerWithClock(30_000);
    await reconciler.checkOnce();
    setFailing(true);
    advance(10_000);
    expect(await reconciler.checkOnce()).toMatchObject({ failures: 1 });
    advance(90_000); // A ~100s crash-recovery outage: every heartbeat is now >30s old.
    expect(await reconciler.checkOnce()).toMatchObject({ failures: 1 });
    setFailing(false);
    advance(10_000);
    await reconciler.checkOnce(); // First successful scan: grace starts here.
    advance(29_999);
    await reconciler.checkOnce();
    advance(1);
    await reconciler.checkOnce(); // Dead executors are still reaped one window later.
    expect(suspended).toEqual([false, true, true, false]);
  });

  it('never treats a non-connection failure as an outage', async () => {
    const { reconciler, suspended, advance, setFailing } = reconcilerWithClock(30_000);
    setFailing(
      Object.assign(new Error('canceling statement due to statement timeout'), {
        code: '57014',
      })
    );
    await reconciler.checkOnce();
    setFailing(false);
    advance(10_000);
    await reconciler.checkOnce();
    expect(suspended).toEqual([false]);
  });

  it('never extends an active grace when connectivity flaps', async () => {
    const { reconciler, suspended, advance, setFailing } = reconcilerWithClock(30_000);
    setFailing(true);
    await reconciler.checkOnce();
    setFailing(false);
    advance(1_000);
    await reconciler.checkOnce(); // grace until +30s from here
    for (let i = 0; i < 2; i += 1) {
      setFailing(true);
      advance(10_000);
      await reconciler.checkOnce();
      setFailing(false);
      advance(1_000);
      await reconciler.checkOnce();
    }
    advance(8_000); // 30s after the first recovery
    await reconciler.checkOnce();
    expect(suspended.at(-1)).toBe(false);
  });

  it('accepts an external outage signal that no scan observed', async () => {
    const { reconciler, suspended, advance } = reconcilerWithClock(30_000);
    await reconciler.checkOnce();
    reconciler.noteDatabaseOutage();
    advance(60_000);
    await reconciler.checkOnce();
    advance(30_000);
    await reconciler.checkOnce();
    expect(suspended).toEqual([false, true, false]);
  });
});
