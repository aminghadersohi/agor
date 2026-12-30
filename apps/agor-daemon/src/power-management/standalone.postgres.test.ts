import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type Socket } from 'node:net';
import {
  type ResolvedPowerManagementConfig,
  resolvePowerManagementConfig,
} from '@agor/core/config';
import {
  AppVariableRepository,
  BranchRepository,
  createDatabase,
  createTenantScopedDatabaseProxy,
  type Database,
  generateId,
  initializeDatabase,
  STANDALONE_POWER_OWNER_KEY as OWNER_KEY,
  STANDALONE_POWER_OWNER_LOCK_FAMILY as OWNER_LOCK_FAMILY,
  STANDALONE_POWER_OWNER_NAMESPACE as OWNER_NAMESPACE,
  PowerPolicyRuntimeSettingsRepository,
  RepoRepository,
  rawRows,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  ScheduleRepository,
  SessionRepository,
  StandalonePowerOwner,
  sql,
  TaskRepository,
  type TenantScopedDatabase,
  UsersRepository,
} from '@agor/core/db';
import {
  type Schedule,
  type Session,
  type SessionID,
  SessionStatus,
  TaskStatus,
} from '@agor/core/types';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { SchedulerService } from '../services/scheduler.js';
import { prepareTaskRuntimeStartup, type StartupContext } from '../startup.js';
import { PowerPolicyController } from './controller.js';

const url = process.env.AGOR_TEST_POSTGRES_URL;
const HOST_A = '00000000-0000-4000-8000-000000000001';
const HOST_B = '00000000-0000-4000-8000-000000000002';
const defaults = resolvePowerManagementConfig({
  mode: 'off',
  poll_interval_ms: 1000,
  provider_timeout_ms: 100,
  stale_after_ms: 2000,
  online_stable_ms: 1000,
  on_battery_debounce_ms: 0,
  recovery_dispatch_interval_ms: 500,
});
class Clock {
  now = 0;
  monotonicMs = () => this.now;
  wallNow = () => new Date(Date.UTC(2026, 0, 1) + this.now);
  sleep = async (ms: number) => {
    this.now += ms;
  };
}
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe.skipIf(!url || process.env.AGOR_DB_DIALECT !== 'postgresql')(
  'standalone power authority (real PostgreSQL)',
  () => {
    let db: Database;
    const owners: StandalonePowerOwner[] = [];
    const children: ChildProcess[] = [];
    let unique = 600000;
    beforeAll(async () => {
      db = createDatabase({ dialect: 'postgresql', url: url! });
      await initializeDatabase(db);
      const rows = rawRows<{ rolsuper: boolean; rolbypassrls: boolean }>(
        await db.execute(
          sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
        )
      );
      expect(rows).toEqual([{ rolsuper: false, rolbypassrls: false }]);
      const rls = rawRows<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        await db.execute(
          sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('app_variables', 'sessions', 'tasks')`
        )
      );
      expect(rls).toHaveLength(3);
      expect(rls.every((r) => r.relrowsecurity && r.relforcerowsecurity)).toBe(true);
    });
    afterAll(async () => {
      for (const child of children)
        if (child.exitCode === null && child.signalCode === null) {
          const exited = once(child, 'exit');
          child.kill('SIGKILL');
          await exited;
        }
      await Promise.all(owners.map((o) => o.close()));
      await (db as Database & { $client: { end(): Promise<void> } }).$client.end();
    });
    const inTenant = <T>(tenant: string, work: (db: TenantScopedDatabase) => Promise<T>) =>
      runWithTenantDatabaseScope(db, tenant, work);
    async function acquire(tenant: string, host = HOST_A) {
      const owner = await StandalonePowerOwner.acquire(url!, tenant, host);
      owners.push(owner);
      return owner;
    }
    async function seed() {
      const tenant = `power-${generateId()}`;
      return inTenant(tenant, async (tx) => {
        const user = await new UsersRepository(tx).create({
          email: `${generateId()}@example.invalid`,
          name: 'Fictional operator',
        });
        const repo = await new RepoRepository(tx).create({
          repo_id: generateId(),
          slug: `fictional/${generateId()}`,
          name: 'Fictional repo',
          repo_type: 'remote',
          remote_url: 'https://example.invalid/repo.git',
          local_path: `/tmp/${generateId()}`,
          default_branch: 'main',
        });
        const branch = await new BranchRepository(tx).create({
          branch_id: generateId(),
          repo_id: repo.repo_id,
          name: 'fictional',
          ref: 'main',
          branch_unique_id: unique++,
          path: `/tmp/${generateId()}`,
          created_by: user.user_id,
        });
        const session = await new SessionRepository(tx).create({
          session_id: generateId() as SessionID,
          branch_id: branch.branch_id,
          created_by: user.user_id,
          agentic_tool: 'claude-code',
        });
        const task = await new TaskRepository(tx).createPending({
          session_id: session.session_id,
          created_by: user.user_id,
          full_prompt: 'Fictional prompt; never launch an executor',
          status: TaskStatus.QUEUED,
        });
        return { tenant, user, branch, session, task };
      });
    }
    async function controller(tenant: string, owner: StandalonePowerOwner, clock = new Clock()) {
      const c = new PowerPolicyController(defaults, null, clock);
      c.setOwnership(owner);
      const state = await inTenant(tenant, (tx) =>
        new PowerPolicyRuntimeSettingsRepository(tx).load(defaults)
      );
      c.configureBeforeStart(state.effective, state.view);
      return c;
    }
    async function apply(
      seed: Awaited<ReturnType<typeof seed>>,
      c: PowerPolicyController,
      mode: ResolvedPowerManagementConfig['mode'],
      revision: number
    ) {
      return c.applyRuntimeMutation(() =>
        inTenant(seed.tenant, async (tx) => {
          await c.assertOwnershipInTransaction(tx);
          return new PowerPolicyRuntimeSettingsRepository(tx).compareAndSwap({
            expectedRevision: revision,
            operation: 'apply',
            runtimeOverride: { mode },
            operatorDefaults: defaults,
            updatedBy: seed.user.user_id,
          });
        })
      );
    }
    const claim = (s: Awaited<ReturnType<typeof seed>>, c: PowerPolicyController) =>
      c.withDispatchPermit('normal', () =>
        inTenant(s.tenant, async (tx) => {
          await c.assertOwnershipInTransaction(tx);
          return new TaskRepository(tx).claimDispatchAndProjectSession(
            s.task.task_id,
            TaskStatus.QUEUED,
            { status: TaskStatus.DISPATCHING }
          );
        })
      );

    it('rejects competing processes and cross-host restart; allows only a new same-host boot after crash', async () => {
      const tenant = `process-${generateId()}`;
      const moduleUrl = new URL(
        '../../../../packages/core/src/db/standalone-power-owner.ts',
        import.meta.url
      ).href;
      const child = spawn(
        process.execPath,
        [
          // Match Vitest's workspace source resolution in an unbuilt CI checkout.
          '--conditions=source',
          '--import',
          'tsx',
          '--input-type=module',
          '-e',
          `
      const {StandalonePowerOwner} = await import(${JSON.stringify(moduleUrl)});
      await StandalonePowerOwner.acquire(process.env.AGOR_TEST_POSTGRES_URL, ${JSON.stringify(tenant)}, ${JSON.stringify(HOST_A)});
      process.stdout.write('owned\\n');
      process.stdin.resume();
    `,
        ],
        { stdio: ['pipe', 'pipe', 'pipe'], env: process.env }
      );
      children.push(child);
      const ready = await new Promise<string>((resolve, reject) => {
        child.stdout!.once('data', (chunk) => resolve(String(chunk)));
        child.once('exit', (code) => reject(new Error(`owner child exited before ready: ${code}`)));
        child.stderr!.on('data', (chunk) => reject(new Error(String(chunk))));
      });
      expect(ready).toBe('owned\n');
      await expect(acquire(tenant)).rejects.toThrow(/ownership unavailable/);
      await expect(acquire(tenant, HOST_B)).rejects.toThrow(/ownership unavailable/);
      const exited = once(child, 'exit');
      child.kill('SIGKILL');
      await exited;
      // The OS closes the disposable owner's backend; explicitly wait for server acknowledgement,
      // not a timing sleep, before attempting same-host restart.
      await inTenant(tenant, async (tx) => {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(${OWNER_LOCK_FAMILY}, hashtext(${tenant}))`
        );
      });
      await expect(acquire(tenant, HOST_B)).rejects.toThrow(/ownership unavailable/);
      const replacement = await acquire(tenant);
      await expect(
        inTenant(tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, replacement))
      ).resolves.toBeUndefined();
    });

    it('binds checks to the actual scoped transaction, not a raw pool handle', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      await expect(
        inTenant(s.tenant, () => StandalonePowerOwner.assertAdmission(db, owner))
      ).resolves.toBeUndefined();
      await expect(
        runWithTenantContext(s.tenant, () => StandalonePowerOwner.assertAdmission(db, owner))
      ).rejects.toThrow(/ownership unavailable/);
    });

    it('keeps the claim transaction fenced across owner disconnect, and never replays the claim', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const c = await controller(s.tenant, owner);
      const checked = deferred();
      const finish = deferred();
      const admitting = inTenant(s.tenant, async (tx) => {
        await c.assertOwnershipInTransaction(tx);
        checked.resolve();
        await finish.promise;
        return new TaskRepository(tx).claimDispatchAndProjectSession(
          s.task.task_id,
          TaskStatus.QUEUED,
          { status: TaskStatus.DISPATCHING }
        );
      });
      await checked.promise;
      await owner.close();
      try {
        await expect(acquire(s.tenant)).rejects.toThrow(/ownership unavailable/);
      } finally {
        finish.resolve();
      }
      expect((await admitting).outcome).toBe('claimed');
      const replacement = await acquire(s.tenant);
      const restarted = await controller(s.tenant, replacement);
      expect((await claim(s, restarted)).value?.outcome).toBe('already_claimed');
      await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
      expect(
        (await inTenant(s.tenant, (tx) => new TaskRepository(tx).findById(s.task.task_id)))?.status
      ).toBe(TaskStatus.DISPATCHING);
    });

    it('fails Off admission after server-side connection loss, despite healthy pooled connections', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const c = await controller(s.tenant, owner);
      await inTenant(s.tenant, async (tx) => {
        const raw = await new AppVariableRepository(tx).getPlain(
          'standalone_power_owner',
          'binding'
        );
        const binding = JSON.parse(raw!);
        // The NOSUPERUSER role may terminate its own disposable backend only.
        await tx.execute(sql`SELECT pg_terminate_backend(${binding.pid})`);
      });
      // Termination is asynchronous: wait until the server released the owner's lock.
      await inTenant(s.tenant, (tx) =>
        tx.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_LOCK_FAMILY}, hashtext(${s.tenant}))`)
      );
      await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
      expect(c.status()).toMatchObject({ mode: 'off', ownership: 'lost', held: false });
      expect(
        (await inTenant(s.tenant, (tx) => new TaskRepository(tx).findById(s.task.task_id)))?.status
      ).toBe(TaskStatus.QUEUED);
      await expect(apply(s, c, 'observe', 0)).rejects.toThrow(/ownership unavailable/);
    });

    it('rejects repeated admissions in every mode after loss without stranding the controller mutex', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      await owner.close();
      for (const mode of ['off', 'observe', 'enforce'] as const) {
        const c = new PowerPolicyController({ ...defaults, mode }, null, new Clock());
        c.setOwnership(owner);
        await expect(c.withDispatchPermit('normal', async () => 'must not run')).rejects.toThrow(
          /ownership unavailable/
        );
        await expect(
          c.withScheduleMaterializationPermit(async () => 'must not run')
        ).rejects.toThrow(/ownership unavailable/);
        await expect(c.withPriorityMutation(async () => 'must not run')).rejects.toThrow(
          /ownership unavailable/
        );
        expect(() => c.setOwnership(owner)).toThrow(/only be attached once/);
      }
    });

    it('persists Apply/reset/audit/restart CAS and fences a stale controller and unowned claimant', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const c = await controller(s.tenant, owner);
      const results = await Promise.allSettled([
        apply(s, c, 'observe', 0),
        apply(s, c, 'enforce', 0),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      await owner.close();
      const replacement = await acquire(s.tenant);
      const restarted = await controller(s.tenant, replacement);
      expect(restarted.status().runtime_settings?.revision).toBe(1);
      await expect(apply(s, c, 'off', 1)).rejects.toThrow(/ownership unavailable/);
      await expect(
        inTenant(s.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx))
      ).rejects.toThrow(/ownership unavailable/);
      await restarted.applyRuntimeMutation(() =>
        inTenant(s.tenant, async (tx) => {
          await restarted.assertOwnershipInTransaction(tx);
          return new PowerPolicyRuntimeSettingsRepository(tx).compareAndSwap({
            expectedRevision: 1,
            operation: 'reset_to_operator_defaults',
            operatorDefaults: defaults,
            updatedBy: s.user.user_id,
          });
        })
      );
      expect(restarted.status()).toMatchObject({
        mode: 'off',
        runtime_settings: { revision: 2, source: 'operator_defaults' },
      });
      const loaded = await controller(s.tenant, replacement);
      expect(loaded.status().runtime_settings?.revision).toBe(2);
      expect(
        await inTenant(s.tenant, (tx) =>
          new AppVariableRepository(tx).getPlain('power_policy_runtime_audit', '0000000000000002')
        )
      ).toContain('reset_to_operator_defaults');
    });

    it('refuses startup repair before touching running or queued Tasks; same-host restart preserves both', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      await inTenant(s.tenant, (tx) =>
        new TaskRepository(tx).update(s.task.task_id, { status: TaskStatus.RUNNING })
      );
      const unowned = new PowerPolicyController(defaults, null, new Clock());
      const ctx = {
        db: createTenantScopedDatabaseProxy(db),
        config: { multi_tenancy: { mode: 'static', static_tenant_id: s.tenant } },
        taskRuntimePolicy: 'standalone',
        powerPolicyController: unowned,
      } as unknown as StartupContext;
      // No mocked repository: if the ownership guard is removed, this reaches the
      // intentionally absent startup services instead of the expected refusal.
      await expect(prepareTaskRuntimeStartup(ctx)).rejects.toThrow(/ownership unavailable/);
      await owner.close();
      const replacement = await acquire(s.tenant);
      ctx.powerPolicyController = await controller(s.tenant, replacement);
      ctx.taskRuntimePolicy = 'shared_postgres';
      await expect(prepareTaskRuntimeStartup(ctx)).resolves.toBeNull();
      expect(
        (await inTenant(s.tenant, (tx) => new TaskRepository(tx).findById(s.task.task_id)))?.status
      ).toBe(TaskStatus.RUNNING);
    });

    it('releases a parked unverified stopping Task at boot only on the owned single host', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      // Reproduce a previous boot's reconciler parking the Task as unverified.
      await inTenant(s.tenant, async (tx) => {
        const tasks = new TaskRepository(tx);
        await tasks.update(s.task.task_id, { status: TaskStatus.RUNNING });
        await new SessionRepository(tx).update(s.session.session_id, {
          status: SessionStatus.STOPPING,
          ready_for_prompt: false,
        });
        await tasks.claimTermination({
          taskId: s.task.task_id,
          cause: 'heartbeat_lost',
          errorMessage: 'Fictional heartbeat loss',
        });
        await tasks.claimTerminationCoordination({
          taskId: s.task.task_id,
          claimToken: 'previous-boot-claim',
          leaseDurationMs: 60_000,
          instanceId: 'previous-daemon',
          bootId: 'previous-boot',
        });
        const parked = await tasks.settleTermination({
          taskId: s.task.task_id,
          outcome: 'unverified',
          coordinationToken: 'previous-boot-claim',
          errorMessage: 'Fictional unverified containment',
          sdkFailure: {
            reason: 'termination_unverified',
            detected_at: new Date().toISOString(),
            termination: 'unverified',
          },
        });
        expect(parked).toMatchObject({ outcome: 'unverified', task: { status: 'stopping' } });
      });

      const scoped = createTenantScopedDatabaseProxy(db);
      const tasks = new TaskRepository(scoped);
      const sessions = new SessionRepository(scoped);
      const sessionsService = {
        get: async (id: string) => sessions.findById(id),
        find: async ({
          query,
        }: {
          query: { status: Session['status']; ready_for_prompt?: boolean };
        }) =>
          (await sessions.findByStatus(query.status)).filter(
            (session) =>
              query.ready_for_prompt === undefined ||
              session.ready_for_prompt === query.ready_for_prompt
          ),
        patch: async (id: string, data: Partial<Session>) => sessions.update(id, data),
      };
      const tasksService = {
        getOrphaned: () => tasks.findOrphaned(),
        get: async (id: string) => tasks.findById(id),
        settleTermination: (input: Parameters<TaskRepository['settleTermination']>[0]) =>
          tasks.settleTermination(input),
      };
      const ctx = {
        app: {
          service: (name: string) => (name === 'tasks' ? tasksService : sessionsService),
        },
        db: scoped,
        sessionsService,
        config: {
          database: { dialect: 'postgresql' },
          deployment: { mode: 'ha', standalone_power_host_id: HOST_A },
          multi_tenancy: { mode: 'static', static_tenant_id: s.tenant },
        },
        taskRuntimePolicy: 'shared_postgres',
        environmentHealthMonitorPolicy: 'standalone',
        powerPolicyController: await controller(s.tenant, owner),
      } as unknown as StartupContext;
      const current = () =>
        inTenant(s.tenant, async (tx) => ({
          task: await new TaskRepository(tx).findById(s.task.task_id),
          session: await new SessionRepository(tx).findById(s.session.session_id),
        }));

      // HA: another replica may own the Task, so boot must not touch it.
      await expect(prepareTaskRuntimeStartup(ctx)).resolves.toBeNull();
      expect((await current()).task?.status).toBe(TaskStatus.STOPPING);

      ctx.config.deployment!.mode = 'standalone';
      const result = await prepareTaskRuntimeStartup(ctx);
      expect(result?.orphanedTasks.map((task) => task.task_id)).toEqual([s.task.task_id]);
      const after = await current();
      expect(after.task).toMatchObject({
        status: TaskStatus.STOPPED,
        sdk_failure: { termination: 'unverified' },
      });
      expect(after.session).toMatchObject({
        status: SessionStatus.IDLE,
        ready_for_prompt: true,
      });
    });

    it('holds real schedule materialization and coalesces missed occurrences without duplicate Sessions', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const clock = new Clock();
      const c = await controller(s.tenant, owner, clock);
      await apply(s, c, 'enforce', 0);
      const database = createTenantScopedDatabaseProxy(db);
      const schedule = await inTenant(s.tenant, (tx) =>
        new ScheduleRepository(tx).create({
          branch_id: s.branch.branch_id,
          created_by: s.user.user_id,
          name: 'Fictional hourly',
          cron_expression: '0 * * * *',
          timezone_mode: 'utc',
          prompt: 'Never launch',
          enabled: true,
          retention: 0,
          agentic_tool_config: { agentic_tool: 'claude-code' },
        })
      );
      const app = {
        get: () => undefined,
        service: () => ({ emit: () => undefined }),
      } as unknown as ConstructorParameters<typeof SchedulerService>[1];
      const scheduler = new SchedulerService(database, app, {
        workIdentity: { instanceId: 'fictional-daemon', bootId: 'fictional-boot' },
        tenantId: s.tenant,
        powerPolicy: c,
        testHooks: {
          afterSessionAdmission: () => {
            throw new Error('fictional boundary: no executor');
          },
        },
      });
      const processSchedule = (
        scheduler as unknown as { processSchedule(schedule: Schedule, now: number): Promise<void> }
      ).processSchedule.bind(scheduler);
      const tick = (time: number) =>
        runWithTenantContext(s.tenant, () => processSchedule(schedule, time));
      const now = Date.UTC(2026, 0, 1, 5, 45);
      await tick(now);
      expect(
        await inTenant(s.tenant, (tx) =>
          new SessionRepository(tx).countByScheduleId(schedule.schedule_id)
        )
      ).toBe(0);
      await c.ingestForTest({ condition: 'online', communication: 'ok' });
      clock.now += 1000;
      await c.ingestForTest({ condition: 'online', communication: 'ok' });
      await expect(tick(now)).rejects.toThrow('fictional boundary: no executor');
      await expect(tick(now)).rejects.toThrow('fictional boundary: no executor');
      expect(
        await inTenant(s.tenant, (tx) =>
          new SessionRepository(tx).countByScheduleId(schedule.schedule_id)
        )
      ).toBe(1);
      expect(
        await inTenant(s.tenant, (tx) =>
          new SessionRepository(tx).findScheduleRun(schedule.schedule_id, Date.UTC(2026, 0, 1, 5))
        )
      ).toBeTruthy();
      await inTenant(s.tenant, async (tx) => {
        const binding = JSON.parse(
          (await new AppVariableRepository(tx).getPlain(OWNER_NAMESPACE, OWNER_KEY))!
        );
        await tx.execute(sql`SELECT pg_terminate_backend(${binding.pid})`);
      });
      // Termination is asynchronous: wait until the server released the owner's lock.
      await inTenant(s.tenant, (tx) =>
        tx.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_LOCK_FAMILY}, hashtext(${s.tenant}))`)
      );
      await expect(tick(now + 3600000)).rejects.toThrow(/ownership unavailable/);
      expect(
        await inTenant(s.tenant, (tx) =>
          new SessionRepository(tx).countByScheduleId(schedule.schedule_id)
        )
      ).toBe(1);
    });

    it('forces tenant isolation for ownership/policy/Tasks and keeps Essential uniqueness under racing transactions', async () => {
      const a = await seed();
      const b = await seed();
      const owner = await acquire(a.tenant);
      await expect(
        inTenant(b.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, owner))
      ).rejects.toThrow(/ownership unavailable/);
      expect(
        await inTenant(b.tenant, (tx) =>
          new AppVariableRepository(tx).getPlain(OWNER_NAMESPACE, OWNER_KEY)
        )
      ).toBeNull();
      expect(
        await inTenant(b.tenant, (tx) => new TaskRepository(tx).findById(a.task.task_id))
      ).toBeNull();
      await inTenant(a.tenant, (tx) =>
        new PowerPolicyRuntimeSettingsRepository(tx).compareAndSwap({
          expectedRevision: 0,
          operation: 'apply',
          runtimeOverride: { mode: 'observe' },
          operatorDefaults: defaults,
          updatedBy: a.user.user_id,
        })
      );
      expect(
        (
          await inTenant(b.tenant, (tx) =>
            new PowerPolicyRuntimeSettingsRepository(tx).load(defaults)
          )
        ).view.revision
      ).toBe(0);
      await inTenant(b.tenant, async (tx) => {
        // Raw SQL deliberately has no application tenant predicate: forced RLS is the guard.
        expect(
          rawRows(
            await tx.execute(
              sql`SELECT value_text FROM app_variables WHERE namespace = ${OWNER_NAMESPACE}`
            )
          )
        ).toEqual([]);
        expect(
          rawRows(
            await tx.execute(
              sql`UPDATE app_variables SET value_text = 'foreign' WHERE tenant_id = ${a.tenant} RETURNING variable_id`
            )
          )
        ).toEqual([]);
        expect(
          rawRows(
            await tx.execute(sql`SELECT task_id FROM tasks WHERE task_id = ${a.task.task_id}`)
          )
        ).toEqual([]);
      });
      const other = await inTenant(a.tenant, (tx) =>
        new SessionRepository(tx).create({
          session_id: generateId() as SessionID,
          branch_id: a.branch.branch_id,
          created_by: a.user.user_id,
          agentic_tool: 'claude-code',
        })
      );
      const results = await Promise.allSettled(
        [a.session, other].map((session) =>
          inTenant(a.tenant, (tx) =>
            new SessionRepository(tx).update(session.session_id, { power_priority: 'essential' })
          )
        )
      );
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      // The other tenant has an independent one-slot cap.
      await expect(
        inTenant(b.tenant, (tx) =>
          new SessionRepository(tx).update(b.session.session_id, { power_priority: 'essential' })
        )
      ).resolves.toBeTruthy();
    });

    it('fails closed on a corrupt private binding without exposing its contents', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      await inTenant(s.tenant, (tx) =>
        new AppVariableRepository(tx).set({
          namespace: OWNER_NAMESPACE,
          key: OWNER_KEY,
          value: 'fictional-private-binding-not-json',
        })
      );
      try {
        await inTenant(s.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, owner));
        throw new Error('corrupt binding admitted');
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toMatch(/ownership unavailable/);
        expect((error as Error).message).not.toContain('fictional-private-binding');
      }
    });

    it('detects the counterfactual removal of FORCE RLS and rolls back the fictional mutation', async () => {
      const a = await seed();
      const b = await seed();
      await acquire(a.tenant);
      const foreign = async (tx: TenantScopedDatabase) =>
        rawRows(
          await tx.execute(
            sql`SELECT value_text FROM app_variables WHERE tenant_id = ${a.tenant} AND namespace = ${OWNER_NAMESPACE}`
          )
        );
      expect(await inTenant(b.tenant, foreign)).toEqual([]);
      await expect(
        inTenant(b.tenant, async (tx) => {
          await tx.execute(sql`ALTER TABLE app_variables NO FORCE ROW LEVEL SECURITY`);
          expect(await foreign(tx)).toHaveLength(1);
          throw new Error('rollback fictional RLS counterfactual');
        })
      ).rejects.toThrow('rollback fictional RLS counterfactual');
      expect(await inTenant(b.tenant, foreign)).toEqual([]);
    });

    async function supervisedController(tenant: string, owner: StandalonePowerOwner) {
      const c = new PowerPolicyController(defaults, null, new Clock());
      c.setOwnership(owner, {
        reacquire: async (previous) => {
          const next = await StandalonePowerOwner.reacquire(url!, HOST_A, previous);
          owners.push(next);
          return next;
        },
        // Tests drive supervision explicitly; the production timer never fires here.
        checkIntervalMs: 3_600_000,
      });
      const state = await inTenant(tenant, (tx) =>
        new PowerPolicyRuntimeSettingsRepository(tx).load(defaults)
      );
      c.configureBeforeStart(state.effective, state.view);
      c.start();
      return c;
    }
    async function runningTask(s: Awaited<ReturnType<typeof seed>>) {
      return inTenant(s.tenant, async (tx) => {
        // Its own Session: the queued claim fixture must stay admissible.
        const session = await new SessionRepository(tx).create({
          session_id: generateId() as SessionID,
          branch_id: s.branch.branch_id,
          created_by: s.user.user_id,
          agentic_tool: 'claude-code',
        });
        const tasks = new TaskRepository(tx);
        const task = await tasks.createPending({
          session_id: session.session_id,
          created_by: s.user.user_id,
          full_prompt: 'Fictional in-flight prompt; the executor is simulated',
          status: TaskStatus.QUEUED,
        });
        return tasks.update(task.task_id, {
          status: TaskStatus.RUNNING,
          last_executor_heartbeat_at: new Date().toISOString(),
        });
      });
    }
    const binding = (tenant: string) =>
      inTenant(tenant, async (tx) =>
        JSON.parse(
          (await new AppVariableRepository(tx).getPlain(OWNER_NAMESPACE, OWNER_KEY)) ?? 'null'
        )
      );
    const findTask = (tenant: string, taskId: string) =>
      inTenant(tenant, (tx) => new TaskRepository(tx).findById(taskId));
    async function dropAuthorityBackend(tenant: string) {
      const { pid } = await binding(tenant);
      // The NOSUPERUSER role may terminate its own disposable backend only; from the
      // owner's side this is what PostgreSQL crash recovery does to every backend.
      await inTenant(tenant, (tx) => tx.execute(sql`SELECT pg_terminate_backend(${pid})`));
      // Termination is asynchronous: wait for the server to release the owner's lock.
      await inTenant(tenant, (tx) =>
        tx.execute(sql`SELECT pg_advisory_xact_lock(${OWNER_LOCK_FAMILY}, hashtext(${tenant}))`)
      );
    }

    it('reacquires in-process after the server drops the authority backend; in-flight Tasks are untouched', async () => {
      const s = await seed();
      const inFlight = await runningTask(s);
      const owner = await acquire(s.tenant);
      const c = await supervisedController(s.tenant, owner);
      try {
        const before = await binding(s.tenant);
        const lostSignal = vi.fn();
        c.onOwnershipLost(lostSignal);
        await dropAuthorityBackend(s.tenant);
        // The closed socket itself signals loss (feeds heartbeat grace) before any probe.
        await vi.waitFor(() => expect(lostSignal).toHaveBeenCalledOnce());
        // Fail closed while lost: no admission may cross a missing authority.
        await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
        expect(c.status().ownership).toBe('lost');
        await expect(c.superviseOwnershipOnce()).resolves.toBe('reacquired');
        expect(c.status().ownership).toBe('owned');
        const after = await binding(s.tenant);
        expect(after.host).toBe(before.host);
        expect(after.boot).not.toBe(before.boot);
        // The lost instance never revives, even though the binding now belongs to this process.
        await expect(
          inTenant(s.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, owner))
        ).rejects.toThrow(/ownership unavailable/);
        expect((await claim(s, c)).value?.outcome).toBe('claimed');
        const survivor = await findTask(s.tenant, inFlight.task_id);
        expect(survivor?.status).toBe(TaskStatus.RUNNING);
        expect(survivor?.last_executor_heartbeat_at).toBe(inFlight.last_executor_heartbeat_at);
      } finally {
        await c.stop();
        await c.closeOwnership();
      }
    });

    it('stays blocked when a competing daemon took ownership during the loss', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const c = await supervisedController(s.tenant, owner);
      try {
        await dropAuthorityBackend(s.tenant);
        // Another same-host daemon wins the free EXCLUSIVE lock and binds a new boot.
        const competitor = await acquire(s.tenant);
        await expect(c.superviseOwnershipOnce()).resolves.toBe('blocked');
        await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
        await expect(
          inTenant(s.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, competitor))
        ).resolves.toBeUndefined();
        // Even once the competitor exits, this process never takes ownership back.
        await competitor.close();
        await expect(c.superviseOwnershipOnce()).resolves.toBe('blocked');
        await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
        expect((await findTask(s.tenant, s.task.task_id))?.status).toBe(TaskStatus.QUEUED);
      } finally {
        await c.stop();
        await c.closeOwnership();
      }
    });

    it("recognizes its own chain's interrupted binding but never another acquire's", async () => {
      const s = await seed();
      const first = await acquire(s.tenant);
      await dropAuthorityBackend(s.tenant);
      // Stands in for an attempt whose COMMIT landed but whose result was never adopted.
      const unadopted = await StandalonePowerOwner.reacquire(url!, HOST_A, first);
      owners.push(unadopted);
      await dropAuthorityBackend(s.tenant);
      const recovered = await StandalonePowerOwner.reacquire(url!, HOST_A, first);
      owners.push(recovered);
      await expect(
        inTenant(s.tenant, (tx) => StandalonePowerOwner.assertAdmission(tx, recovered))
      ).resolves.toBeUndefined();
      // A separate acquire is a different chain, even in this process.
      await dropAuthorityBackend(s.tenant);
      const other = await acquire(s.tenant);
      await other.close();
      await expect(StandalonePowerOwner.reacquire(url!, HOST_A, recovered)).rejects.toMatchObject({
        reason: 'superseded',
      });
    });

    it('settles a reacquire against a half-open server instead of hanging', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      // Accepts TCP and never answers: what a server stuck mid-restart looks like.
      const sockets = new Set<Socket>();
      const silent = createServer((socket) => {
        sockets.add(socket);
      });
      await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
      const port = (silent.address() as { port: number }).port;
      const silentUrl = new URL(url!);
      silentUrl.hostname = '127.0.0.1';
      silentUrl.port = String(port);
      try {
        const error = await StandalonePowerOwner.reacquire(silentUrl.href, HOST_A, owner, {
          deadlineMs: 300,
        }).catch((e: unknown) => e);
        expect(error).toMatchObject({
          name: 'StandalonePowerOwnershipError',
          reason: 'unavailable',
        });
      } finally {
        for (const socket of sockets) socket.destroy();
        await new Promise<void>((resolve) => silent.close(() => resolve()));
      }
    });

    it('retries while another backend holds the acquisition fence, then reacquires its own binding', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const c = await supervisedController(s.tenant, owner);
      const held = deferred();
      const release = deferred();
      try {
        await dropAuthorityBackend(s.tenant);
        // An in-flight admission elsewhere holds the SHARED transaction lock.
        const fence = inTenant(s.tenant, async (tx) => {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock_shared(${OWNER_LOCK_FAMILY}, hashtext(${s.tenant}))`
          );
          held.resolve();
          await release.promise;
        });
        await held.promise;
        await expect(c.superviseOwnershipOnce()).resolves.toBe('retrying');
        await expect(claim(s, c)).rejects.toThrow(/ownership unavailable/);
        release.resolve();
        await fence;
        await expect(c.superviseOwnershipOnce()).resolves.toBe('reacquired');
        expect((await claim(s, c)).value?.outcome).toBe('claimed');
      } finally {
        release.resolve();
        await c.stop();
        await c.closeOwnership();
      }
    });

    it('keeps queued work durable through battery/critical/stale recovery and paces real claims with fictional time', async () => {
      const s = await seed();
      const owner = await acquire(s.tenant);
      const clock = new Clock();
      const c = await controller(s.tenant, owner, clock);
      await apply(s, c, 'observe', 0);
      await c.ingestForTest({ condition: 'battery', communication: 'ok', critical: true });
      // Observe must still admit: use a separate pending Task for the later Enforce sweep.
      expect((await claim(s, c)).value?.outcome).toBe('claimed');
      await apply(s, c, 'enforce', 1);
      expect((await claim(s, c)).decision.outcome).toBe('held');
      await c.ingestForTest({ condition: 'online', communication: 'ok' });
      clock.now += 1000;
      await c.ingestForTest({ condition: 'online', communication: 'ok' });
      const admissions: number[] = [];
      await Promise.all(
        [1, 2, 3].map(() =>
          c.withDispatchPermit('normal', () =>
            inTenant(s.tenant, async (tx) => {
              await c.assertOwnershipInTransaction(tx);
              admissions.push(clock.now);
              return new AppVariableRepository(tx).set({
                namespace: 'fictional_admission',
                key: String(admissions.length),
                value: 'paced',
              });
            })
          )
        )
      );
      expect(admissions).toEqual([1000, 1500, 2000]);
      clock.now += 2001;
      expect((await claim(s, c)).decision.outcome).toBe('held');
      // Policy swap must not re-stamp a stale provider observation as fresh.
      await apply(s, c, 'enforce', 2);
      expect((await claim(s, c)).decision.outcome).toBe('held');
      expect(
        (await inTenant(s.tenant, (tx) => new TaskRepository(tx).findById(s.task.task_id)))?.status
      ).toBe(TaskStatus.DISPATCHING);
    });

    // Opt-in (needs control of a disposable server): a real crash restart, e.g.
    // `pg_ctl -D <throwaway> restart -m immediate`. Runs last: it resets every backend.
    it.skipIf(!process.env.AGOR_TEST_POSTGRES_CRASH_COMMAND)(
      'reacquires after a real PostgreSQL crash restart without failing in-flight Tasks',
      async () => {
        const s = await seed();
        const inFlight = await runningTask(s);
        const owner = await acquire(s.tenant);
        const c = await supervisedController(s.tenant, owner);
        try {
          execFileSync('/bin/sh', ['-c', process.env.AGOR_TEST_POSTGRES_CRASH_COMMAND!], {
            stdio: 'ignore',
          });
          // The postmaster resets backends asynchronously: probes may still see the
          // old backend ('owned'), then fail while recovery runs ('retrying').
          let outcome = await c.superviseOwnershipOnce();
          for (let attempt = 0; outcome !== 'reacquired' && attempt < 60; attempt += 1) {
            expect(['owned', 'retrying']).toContain(outcome);
            await new Promise((resolve) => setTimeout(resolve, 500));
            outcome = await c.superviseOwnershipOnce();
          }
          expect(outcome).toBe('reacquired');
          // The shared pool may still hold sockets from before the crash.
          for (let attempt = 0; ; attempt += 1) {
            try {
              await findTask(s.tenant, inFlight.task_id);
              break;
            } catch (error) {
              if (attempt >= 5) throw error;
            }
          }
          expect((await claim(s, c)).value?.outcome).toBe('claimed');
          expect((await findTask(s.tenant, inFlight.task_id))?.status).toBe(TaskStatus.RUNNING);
        } finally {
          await c.stop();
          await c.closeOwnership();
        }
      },
      60_000
    );
  }
);
