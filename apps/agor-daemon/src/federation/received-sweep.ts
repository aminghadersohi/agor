import {
  BranchRepository,
  findReceivedDispatchBranchRefs,
  RepoRepository,
  runWithTenantContext,
  runWithTenantDatabaseScope,
  summarizeBranchSessionActivity,
  type TenantScopeAwareDatabase,
  UsersRepository,
} from '@agor/core/db';
import {
  type AuthenticatedParams,
  type BranchFilesystemAction,
  FEDERATION_DISPATCH_CONTEXT_KEY,
  getBranchCleanupBlockReason,
  type TenantID,
  type User,
} from '@agor/core/types';
import type { FederationReceivedSweep } from './link-poller.js';

/** At most this many marked branches are inspected per sweep. */
const MAX_BRANCHES_PER_SWEEP = 200;

/** The one service call the sweep needs; the Feathers app satisfies it. */
export interface FederationArchiveInvoker {
  archive(
    branchId: string,
    filesystemAction: BranchFilesystemAction,
    params: AuthenticatedParams & { route: { id: string } }
  ): Promise<unknown>;
}

export interface ReceivedBranchCleanupDecision {
  archive: boolean;
  reason: string;
}

/**
 * Pure peer-side decision for a branch this daemon created for an incoming
 * dispatch. Archive once every Session has been idle for `idleMs`; a busy
 * Session always defers; a pull request URL defers until `keepMaxMs` of
 * idleness, matching the origin's hold.
 */
export function decideReceivedBranchCleanup(input: {
  now: Date;
  idleMs: number;
  keepMaxMs: number;
  busy: boolean;
  lastActivityAt: Date;
  hasPullRequest: boolean;
}): ReceivedBranchCleanupDecision {
  if (input.busy) return { archive: false, reason: 'a session is active' };
  const idleFor = input.now.getTime() - input.lastActivityAt.getTime();
  if (idleFor < input.idleMs) return { archive: false, reason: 'recently active' };
  if (input.hasPullRequest && idleFor < Math.max(input.keepMaxMs, input.idleMs)) {
    return { archive: false, reason: 'has a pull request' };
  }
  return { archive: true, reason: 'idle past the received-branch window' };
}

/**
 * Peer-side safety net: archives branches created for a federation dispatch
 * (marked `custom_context.federation_dispatch` by the origin at dispatch time)
 * once their Sessions have been idle. Covers origins that went away or never
 * clean up. Runs from the federation poll loop, static single-tenant only,
 * and archives as the branch's creator (the origin's peer key owner) through
 * the ordinary authorized archive route.
 */
export class FederationReceivedBranchSweeper implements FederationReceivedSweep {
  constructor(
    private readonly db: TenantScopeAwareDatabase,
    private readonly invoker: FederationArchiveInvoker,
    private readonly options: { tenantId: TenantID | string; idleMs: number; keepMaxMs: number }
  ) {}

  /** Returns how many branches were archived. */
  async sweepOnce(now: Date): Promise<number> {
    const tenantId = this.options.tenantId;
    return runWithTenantContext(tenantId, async () => {
      let archived = 0;
      let cursor: string | undefined;
      for (let seen = 0; seen < MAX_BRANCHES_PER_SWEEP; ) {
        const refs = await runWithTenantDatabaseScope(this.db, tenantId, (db) =>
          findReceivedDispatchBranchRefs(db, { afterBranchId: cursor, limit: 50 })
        );
        if (refs.length === 0) break;
        cursor = refs.at(-1)?.branch_id;
        seen += refs.length;
        for (const ref of refs) {
          try {
            if (await this.sweepBranch(ref.branch_id, ref.updated_at, now)) archived += 1;
          } catch {
            // One stuck branch (running environment, revoked owner) must not stop the sweep.
            console.warn('[federation-received-sweep] branch_archive_failed');
          }
        }
        if (refs.length < 50) break;
      }
      return archived;
    });
  }

  private async sweepBranch(branchId: string, updatedAt: Date, now: Date): Promise<boolean> {
    const tenantId = this.options.tenantId;
    const prepared = await runWithTenantDatabaseScope(this.db, tenantId, async (db) => {
      const branch = await new BranchRepository(db).findById(branchId);
      if (!branch || branch.archived || !branch.custom_context?.[FEDERATION_DISPATCH_CONTEXT_KEY])
        return null;
      const activity = await summarizeBranchSessionActivity(db, branchId);
      const lastActivityAt = new Date(
        Math.max(updatedAt.getTime(), activity.last_activity_at?.getTime() ?? 0)
      );
      const decision = decideReceivedBranchCleanup({
        now,
        idleMs: this.options.idleMs,
        keepMaxMs: this.options.keepMaxMs,
        busy: activity.busy,
        lastActivityAt,
        hasPullRequest: Boolean(branch.pull_request_url),
      });
      if (!decision.archive) return null;
      const user = await new UsersRepository(db).findById(branch.created_by);
      if (!user) return null;
      const repo = await new RepoRepository(db).findById(branch.repo_id);
      const cleanBlocked = getBranchCleanupBlockReason(
        repo?.cleanup_policy,
        branch.cleanup_protected ?? false
      );
      return { user, clean: !cleanBlocked };
    });
    if (!prepared) return false;
    const params = {
      route: { id: branchId },
      provider: undefined,
      user: prepared.user as User,
      authenticated: true,
      tenant: { tenant_id: tenantId as TenantID, source: 'explicit' as const },
    } as unknown as AuthenticatedParams & { route: { id: string } };
    if (prepared.clean) {
      try {
        await this.invoker.archive(branchId, 'cleaned', params);
        return true;
      } catch {
        // Cleanup admission can refuse (workspace access); archive without it.
      }
    }
    await this.invoker.archive(branchId, 'preserved', params);
    return true;
  }
}
