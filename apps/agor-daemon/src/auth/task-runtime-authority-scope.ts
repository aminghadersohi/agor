import {
  type CurrentTaskExecutorSessionTokenAuthority,
  isPostgresDatabaseHandle,
  type TaskRuntimeAuthorityScope,
} from '@agor/core/db';
import type { AuthenticatedTaskExecutorRuntimeAuthority } from './executor-runtime-scope.js';

/** In-process Task bearer check (SessionTokenService) used when there is no durable token row. */
export interface TaskTokenAuthorityChecker {
  isTaskTokenAuthorityCurrent?(input: CurrentTaskExecutorSessionTokenAuthority): Promise<boolean>;
}

/**
 * Build the repository authority scope for an authenticated Task executor bearer.
 *
 * PostgreSQL validates the durable token row inside the repository transaction.
 * SQLite has no such row, so the decision must come from the in-process token
 * map here; omitting it makes every SQLite Task look revoked. Every caller of
 * TaskRepository runtime-authority checks must go through this helper.
 */
export async function buildTaskRuntimeAuthorityScope(
  db: Parameters<typeof isPostgresDatabaseHandle>[0],
  authority: AuthenticatedTaskExecutorRuntimeAuthority,
  checker?: TaskTokenAuthorityChecker
): Promise<TaskRuntimeAuthorityScope> {
  const scope: TaskRuntimeAuthorityScope = {
    token_fingerprint: authority.tokenFingerprint,
    principal_user_id: authority.userId,
    session_id: authority.sessionId,
    branch_id: authority.branchId,
  };
  if (isPostgresDatabaseHandle(db)) return scope;
  const check = checker?.isTaskTokenAuthorityCurrent;
  if (!check) throw new Error('Executor task token authority is unavailable');
  scope.standalone_token_current = await check.call(checker, {
    tenantId: authority.tenantId,
    tokenFingerprint: authority.tokenFingerprint,
    sessionId: authority.sessionId,
    taskId: authority.taskId,
    branchId: authority.branchId,
    userId: authority.userId,
  });
  return scope;
}
