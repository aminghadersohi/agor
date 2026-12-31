import { assertNoEgress } from '../../../../packages/core/src/test/no-egress';

assertNoEgress();

import {
  BranchRepository,
  createTenantScopedDatabaseProxy,
  generateId,
  RepoRepository,
  runWithTenantDatabaseScope,
  SessionRepository,
  UsersRepository,
} from '@agor/core/db';
import { FEDERATION_DISPATCH_CONTEXT_KEY } from '@agor/core/types';
import { describe, expect, it, vi } from 'vitest';
import type { Database } from '../../../../packages/core/src/db/client';
import { dbTest } from '../../../../packages/core/src/db/test-helpers';
import {
  decideReceivedBranchCleanup,
  type FederationArchiveInvoker,
  FederationReceivedBranchSweeper,
} from './received-sweep';

const TENANT = 'default';
const DAY = 24 * 60 * 60_000;
const IDLE = 3 * DAY;
const KEEP = 7 * DAY;

describe('decideReceivedBranchCleanup', () => {
  const now = new Date('2027-01-10T00:00:00Z');
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  const base = { now, idleMs: IDLE, keepMaxMs: KEEP, busy: false, hasPullRequest: false };

  it('archives only after three idle days', () => {
    expect(decideReceivedBranchCleanup({ ...base, lastActivityAt: ago(2) }).archive).toBe(false);
    expect(decideReceivedBranchCleanup({ ...base, lastActivityAt: ago(3) }).archive).toBe(true);
  });

  it('never archives a busy branch and holds a pull request to the keep window', () => {
    expect(
      decideReceivedBranchCleanup({ ...base, busy: true, lastActivityAt: ago(30) }).archive
    ).toBe(false);
    expect(
      decideReceivedBranchCleanup({ ...base, hasPullRequest: true, lastActivityAt: ago(4) })
    ).toEqual({ archive: false, reason: 'has a pull request' });
    expect(
      decideReceivedBranchCleanup({ ...base, hasPullRequest: true, lastActivityAt: ago(7) }).archive
    ).toBe(true);
  });
});

describe('FederationReceivedBranchSweeper', () => {
  async function seed(raw: Database) {
    const db = createTenantScopedDatabaseProxy(raw);
    const scoped = <T>(fn: (unit: Database) => Promise<T>) =>
      runWithTenantDatabaseScope(db, TENANT, fn);
    const created = await scoped(async (unit) => {
      const user = await new UsersRepository(unit).create({
        email: `${generateId()}@example.invalid`,
        name: 'Peer key owner',
        role: 'admin',
      });
      const repo = await new RepoRepository(unit).create({
        repo_id: generateId(),
        slug: `recv-${generateId()}`,
        name: 'Repo',
        repo_type: 'remote',
        remote_url: 'git@github.com:org/repo.git',
        local_path: '/tmp/unused',
        default_branch: 'main',
      });
      const branch = (name: string, marked: boolean) =>
        new BranchRepository(unit).create({
          branch_id: generateId(),
          repo_id: repo.repo_id,
          created_by: user.user_id,
          name,
          ref: name,
          branch_unique_id: Math.floor(Math.random() * 1_000_000),
          path: `/tmp/unused-${name}-${generateId()}`,
          ...(marked
            ? {
                custom_context: {
                  [FEDERATION_DISPATCH_CONTEXT_KEY]: { received_at: '2026-12-30T00:00:00Z' },
                },
              }
            : {}),
        });
      const received = await branch('received', true);
      const local = await branch('local-work', false);
      const busy = await branch('received-busy', true);
      await new SessionRepository(unit).create({
        branch_id: busy.branch_id,
        created_by: user.user_id,
        agentic_tool: 'claude-code',
        status: 'running',
      } as never);
      return { user, received, local, busy };
    });
    const archive = vi.fn<FederationArchiveInvoker['archive']>(async () => ({}));
    const sweeper = new FederationReceivedBranchSweeper(
      db,
      { archive },
      { tenantId: TENANT, idleMs: IDLE, keepMaxMs: KEEP }
    );
    return { ...created, archive, sweeper };
  }

  dbTest('leaves recently active received branches alone', async ({ db: raw }) => {
    const s = await seed(raw);
    expect(await s.sweeper.sweepOnce(new Date(Date.now() + 2 * DAY))).toBe(0);
    expect(s.archive).not.toHaveBeenCalled();
  });

  dbTest(
    'archives idle marked branches as their creator, skipping busy and unmarked ones',
    async ({ db: raw }) => {
      const s = await seed(raw);
      expect(await s.sweeper.sweepOnce(new Date(Date.now() + 4 * DAY))).toBe(1);
      expect(s.archive).toHaveBeenCalledTimes(1);
      const [branchId, action, params] = s.archive.mock.calls[0];
      expect(branchId).toBe(s.received.branch_id);
      // The repo has no cleanup policy, so files are preserved rather than cleaned.
      expect(action).toBe('preserved');
      expect(params.user).toMatchObject({ user_id: s.user.user_id });
      expect(params.tenant).toMatchObject({ tenant_id: TENANT });
    }
  );

  dbTest('keeps sweeping after one branch fails to archive', async ({ db: raw }) => {
    const s = await seed(raw);
    s.archive.mockRejectedValue(new Error('environment is running'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await s.sweeper.sweepOnce(new Date(Date.now() + 4 * DAY))).toBe(0);
    } finally {
      warn.mockRestore();
    }
    expect(s.archive).toHaveBeenCalledTimes(1);
  });
});
