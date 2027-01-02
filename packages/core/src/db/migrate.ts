/**
 * Database Migration Runner
 *
 * Uses Drizzle's built-in migration system to automatically apply schema changes.
 *
 * **How it works:**
 * - Migrations are auto-generated from schema.ts using `pnpm db:generate`
 * - Migration SQL files live in drizzle/ folder
 * - Drizzle tracks applied migrations in __drizzle_migrations table
 * - Each migration runs in a transaction (auto-rollback on failure)
 *
 * **Developer workflow:**
 * 1. Edit schema.ts to make schema changes
 * 2. Run `pnpm db:generate` to create migration SQL
 * 3. Review generated SQL in drizzle/XXXX.sql
 * 4. Commit migration to git
 * 5. Daemon auto-applies on startup
 *
 * **Single source of truth:** packages/core/src/db/schema.ts
 */

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sql } from 'drizzle-orm';
import { migrate as migrateSQLite } from 'drizzle-orm/libsql/migrator';
import { migrate as migratePostgres } from 'drizzle-orm/postgres-js/migrator';
import type { Database } from './client';
import {
  getDatabaseInstanceDialect,
  insert,
  isPostgresDatabase,
  isSQLiteDatabase,
  runDatabaseTransaction,
} from './database-wrapper';
import { sanitizeDbError } from './sanitize-error';
import { boards } from './schema';
import type { DatabaseDialect } from './schema-factory';
import { getCurrentTenantId } from './tenant-scope';

/**
 * Error thrown when migration fails
 */
export class MigrationError extends Error {
  constructor(
    message: string,
    public readonly cause?: unknown
  ) {
    super(message);
    this.name = 'MigrationError';
  }
}

/** Stable diagnostic shared with PostgreSQL 0095; never exposes driver text. */
export const OWNER_ATTRIBUTION_SQLSTATE = 'P0095';

/** Maximum length of an automation-facing migration impact summary. */
export const MIGRATION_IMPACT_SUMMARY_MAX_LENGTH = 200;

export type MigrationImpactClassification =
  | 'schema'
  | 'data'
  | 'protocol'
  | 'performance'
  | 'unknown';
export type MigrationUserAction = 'none' | 'required' | 'unknown';
export type MigrationRollbackCompatibility = 'compatible' | 'incompatible' | 'unknown';

/** Bounded metadata maintained by the migration runtime, never inferred from SQL or CLI text. */
export interface MigrationImpact {
  classification: MigrationImpactClassification;
  userAction: MigrationUserAction;
  rollbackCompatibility: MigrationRollbackCompatibility;
  summary: string;
}

export interface MigrationImpactPolicy {
  requiresOfflineCutover: boolean;
  impact: Readonly<MigrationImpact>;
}

export interface PendingMigrationIntrospection {
  name: string;
  requiresOfflineCutover: boolean;
  impact: MigrationImpact;
}

/** Stable, versioned contract returned by migration status tooling. */
export interface MigrationStatusIntrospection {
  schemaVersion: 1;
  dialect: DatabaseDialect;
  appliedMigrations: string[];
  pendingMigrations: PendingMigrationIntrospection[];
  requiresOfflineCutover: boolean;
  databaseAheadOfBinary: boolean;
}

function defineMigrationImpact(impact: MigrationImpact): Readonly<MigrationImpact> {
  if (impact.summary.length > MIGRATION_IMPACT_SUMMARY_MAX_LENGTH) {
    throw new Error(
      `Migration impact summary exceeds ${MIGRATION_IMPACT_SUMMARY_MAX_LENGTH} characters`
    );
  }
  return Object.freeze(impact);
}

const UNKNOWN_MIGRATION_IMPACT = defineMigrationImpact({
  classification: 'unknown',
  userAction: 'unknown',
  rollbackCompatibility: 'unknown',
  summary: 'Migration impact metadata is unavailable.',
});

const QUEUED_MESSAGES_MIGRATION_POLICY: MigrationImpactPolicy = {
  requiresOfflineCutover: false,
  impact: defineMigrationImpact({
    classification: 'data',
    userAction: 'required',
    rollbackCompatibility: 'compatible',
    summary: 'Queued work interrupted by the migration may need to be submitted again.',
  }),
};

export function createMigrationImpactRegistry(
  entries: ReadonlyArray<readonly [string, MigrationImpactPolicy]>
): {
  impacts: ReadonlyMap<string, MigrationImpactPolicy>;
  offlineCutoverMigrations: ReadonlySet<string>;
} {
  const impacts = new Map(entries);
  const offlineCutoverMigrations = new Set(
    entries.filter(([, policy]) => policy.requiresOfflineCutover).map(([name]) => name)
  );
  return { impacts, offlineCutoverMigrations };
}

const MIGRATION_IMPACT_REGISTRY = createMigrationImpactRegistry([
  [
    '9039_federation_peer_alternate_urls',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds optional alternate addresses to LAN federation peers. Existing peers keep their single address; older binaries ignore the column.',
      }),
    },
  ],
  [
    '9038_federation_link_cleanup',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds cleanup tracking to LAN federation links so origins archive finished peer branches. Older binaries ignore the columns.',
      }),
    },
  ],
  [
    '9037_federation',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds LAN federation peers and remote Session links. Nothing changes until an administrator adds a peer; older binaries ignore both tables.',
      }),
    },
  ],
  [
    '9036_session_reminder_wake_conditions',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds optional GitHub pull request wake conditions to Session reminders. Older binaries ignore the columns and deliver conditional reminders at their deadline.',
      }),
    },
  ],
  [
    '9035_schedule_failure_attempt_fence',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'incompatible',
        summary:
          'Fences failure-notification attempts. Stop all writers before upgrading; never roll back to unfenced writers while notifications are active.',
      }),
    },
  ],
  [
    '9034_schedule_failure_notifications',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'required',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds a content-free failure notification outbox. Configure one authorized Slack gateway alert target to deliver; ambiguous sends are never blindly retried. Older binaries ignore the table.',
      }),
    },
  ],
  [
    '9033_schedule_execution_policy',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Retains unused schedule-policy columns for compatibility. This release does not read them, disable schedules, or change skill loading.',
      }),
    },
  ],
  // SQLite and PostgreSQL number the same Knowledge migration differently.
  ...['0119_kb_namespace_others_can_tighten', '0120_kb_namespace_others_can_tighten'].map(
    (name) =>
      [
        name,
        {
          // Older daemons still store write-for-everyone on new namespaces, so none may overlap.
          requiresOfflineCutover: true,
          impact: defineMigrationImpact({
            classification: 'data',
            userAction: 'required',
            rollbackCompatibility: 'compatible',
            summary:
              'Stops Knowledge namespaces granting write to every member. Stop all daemons first: older ones keep creating member-writable namespaces. Owners can reopen access in settings.',
          }),
        },
      ] as const
  ),
  // SQLite and PostgreSQL number the same Teams migration differently.
  ...['0117_teams_gateway_ha', '0118_teams_gateway_ha'].map(
    (name) =>
      [
        name,
        {
          requiresOfflineCutover: false,
          impact: defineMigrationImpact({
            classification: 'protocol',
            userAction: 'required',
            rollbackCompatibility: 'compatible',
            summary:
              'Disables existing Teams channels; re-enable them once every daemon runs this version. Other providers keep working on older daemons. Disable Teams before rollback; never replay ambiguous deliveries.',
          }),
        },
      ] as const
  ),
  [
    '9032_session_attention_states',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds per-user session attention storage if absent, verifies its shape, and seeds it from the shared ready flag. Older binaries ignore the defaulted column and the table.',
      }),
    },
  ],
  [
    '9030_branch_front_desk_sessions',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds the branch front-desk slot table if absent and verifies its shape. Older binaries never read it; rolling back leaves declared front desks unused.',
      }),
    },
  ],
  [
    '0114_restore_session_indexes',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'performance',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Recreates two declared SQLite session indexes dropped by an earlier table rebuild. Adds no columns or constraints, so older binaries are unaffected.',
      }),
    },
  ],
  [
    '0113_session_recency_not_null',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'performance',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Backfills missing session recency from creation time and requires updated_at on every session. Enables direct recency sorting; existing writers already supply the timestamp.',
      }),
    },
  ],
  [
    '0111_management_ownership_transfer',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Removes immutable-owner triggers. Shared application commands validate and authorize management transfers. Existing reference guards and tenant isolation remain; no resource rows are rewritten.',
      }),
    },
  ],
  [
    '9026_branch_color_override',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'schema',
        userAction: 'none',
        rollbackCompatibility: 'compatible',
        summary:
          'Adds the optional branch color_override column. Older binaries ignore the additive column; rolling back leaves stored colors unread.',
      }),
    },
  ],
  [
    '9021_gateway_outbound_thread_seed',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'incompatible',
        summary:
          'Moves gateway outbound thread uniqueness onto seed_thread_id. Stop all old daemons first: older binaries write no seed key, so seeded threads stop routing inbound replies.',
      }),
    },
  ],
  [
    '9020_standalone_power_ownership',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'incompatible',
        summary:
          'Stop all old daemons before migration. Bound hosts retain their identity. Older binaries cannot enforce standalone admission ownership and must not share this database.',
      }),
    },
  ],
  [
    '0107_branch_permanent_deletion',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'incompatible',
        summary:
          'Adds sticky branch deletion admission. Stop old writers before enabling permanent deletion; older binaries do not honor the fence.',
      }),
    },
  ],
  [
    '0105_mcp_oauth_grant_attribution',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'incompatible',
        summary:
          'Retires unattributed shared MCP OAuth grants; current admins must consent again. Preserves per-user grants. Stop all daemons before migration; older writers cannot supply required attribution.',
      }),
    },
  ],
  [
    '0104_environment_command_discovery',
    {
      requiresOfflineCutover: false,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'compatible',
        summary:
          'Extends bounded environment discovery to stopping rows. Coordinate homogeneous daemon/executor rollout and external Job deadlines before enabling HA hybrid commands; disable hybrid before rollback.',
      }),
    },
  ],
  ['0030_migrate_queued_messages', QUEUED_MESSAGES_MIGRATION_POLICY],
  ['0040_migrate_queued_messages', QUEUED_MESSAGES_MIGRATION_POLICY],
  ...[
    '0074_knowledge_embedding_claims',
    '0078_mcp_oauth_pending_flows',
    '0082_github_install_state',
    '0091_codex_device_auth_attempts',
    '0095_board_branch_capability_policies',
    '0098_board_branch_capability_policies',
    '0099_shared_session_prompting',
    '0100_claude_oauth_attempts',
    '9015_mcp_oauth_client_registrations',
    '9016_oauth_authority_watermark_reconciliation',
    '9017_fork_migration_collision_repair',
    '0110_user_provider_oauth_grants',
    '0102_shared_session_prompting',
  ].map(
    (name) =>
      [
        name,
        {
          requiresOfflineCutover: true,
          impact: defineMigrationImpact({
            classification: 'protocol',
            userAction: 'required',
            rollbackCompatibility: 'incompatible',
            summary: 'Requires a coordinated offline cutover and is not rollback compatible.',
          }),
        },
      ] as const
  ),
  [
    '0083_transcript_hydration_keysets',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'performance',
        userAction: 'required',
        rollbackCompatibility: 'compatible',
        summary: 'Requires a coordinated offline cutover to build indexes; rollback is compatible.',
      }),
    },
  ],
  [
    '0092_add_user_credential_generation',
    {
      requiresOfflineCutover: true,
      impact: defineMigrationImpact({
        classification: 'protocol',
        userAction: 'required',
        rollbackCompatibility: 'compatible',
        summary:
          'Requires a coordinated offline cutover so every daemon uses credential-generation token claims; older code may ignore the additive column.',
      }),
    },
  ],
  ...[
    '0111_transitive_completion_subscriptions',
    '0112_retire_completion_discovery',
    '0113_callback_ownership_reconciliation',
  ].map(
    (name) =>
      [
        name,
        {
          requiresOfflineCutover: false,
          impact: defineMigrationImpact({
            classification: 'schema',
            userAction: 'none',
            rollbackCompatibility: 'compatible',
            summary:
              'Retains inert storage from the withdrawn root-propagation draft; no completion subscriptions are created or delivered.',
          }),
        },
      ] as const
  ),
]);

const NO_OFFLINE_ACTION_SUMMARY =
  'No offline cutover is required for this database and migration state.';

export function getMigrationImpact(name: string): MigrationImpact {
  return MIGRATION_IMPACT_REGISTRY.impacts.get(name)?.impact ?? UNKNOWN_MIGRATION_IMPACT;
}

export function introspectMigrationStatus(
  dialect: DatabaseDialect,
  status: {
    pending: readonly string[];
    applied: readonly string[];
    dbAheadOfBinary: boolean;
  }
): MigrationStatusIntrospection {
  const offline = new Set(pendingOfflineCutoverMigrations(dialect, status));
  const pendingMigrations = status.pending.map((name) => {
    const requiresOfflineCutover = offline.has(name);
    const registeredPolicy = MIGRATION_IMPACT_REGISTRY.impacts.get(name);
    const registeredImpact = registeredPolicy?.impact ?? UNKNOWN_MIGRATION_IMPACT;
    const impact =
      registeredPolicy?.requiresOfflineCutover === true && !requiresOfflineCutover
        ? defineMigrationImpact({
            ...registeredImpact,
            userAction: 'none',
            summary: NO_OFFLINE_ACTION_SUMMARY,
          })
        : registeredImpact;
    return { name, requiresOfflineCutover, impact };
  });
  return {
    schemaVersion: 1,
    dialect,
    appliedMigrations: [...status.applied],
    pendingMigrations,
    requiresOfflineCutover: pendingMigrations.some((migration) => migration.requiresOfflineCutover),
    databaseAheadOfBinary: status.dbAheadOfBinary,
  };
}

export interface RunMigrationsOptions {
  /**
   * Acknowledge that every daemon using this existing database is stopped.
   * This is deliberately separate from ordinary non-interactive confirmation.
   */
  allowOfflineCutover?: boolean;
}

export class OfflineMigrationCutoverRequiredError extends MigrationError {
  readonly migrations: string[];

  constructor(migrations: string[]) {
    super(
      `Offline migration cutover required for: ${migrations.join(', ')}. Stop every daemon using this database, run \`agor db migrate --offline-cutover\` once, then start only daemons running the new version.`
    );
    this.name = 'OfflineMigrationCutoverRequiredError';
    this.migrations = migrations;
  }
}

export function pendingOfflineCutoverMigrations(
  _dialect: DatabaseDialect,
  status: {
    pending: readonly string[];
    applied: readonly string[];
  }
): string[] {
  // A genuinely fresh database cannot have an old worker using the previous
  // protocol or schema, so first installation remains automatic.
  if (status.applied.length === 0) return [];
  return status.pending.filter((tag) =>
    MIGRATION_IMPACT_REGISTRY.offlineCutoverMigrations.has(tag)
  );
}

/**
 * SQLite cannot interpolate object ids into a trigger/constraint error. Run a
 * readable preflight before the transactional migration so operators know
 * exactly which protected resources need explicit same-tenant attribution.
 */
export async function preflightSQLiteCapabilityPolicyOwners(db: Database): Promise<void> {
  if (!isSQLiteDatabase(db)) return;
  const result = await db.run(sql`
    SELECT 'board' AS kind, b.board_id AS id
    FROM boards b
    WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.role IN ('admin','superadmin'))
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = b.created_by)
      AND NOT EXISTS (
        SELECT 1 FROM board_owners bo
        JOIN users u ON u.user_id = bo.user_id
        WHERE bo.board_id = b.board_id
      )
    UNION ALL
    SELECT 'branch' AS kind, br.branch_id AS id
    FROM branches br
    WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.role IN ('admin','superadmin'))
      AND NOT EXISTS (SELECT 1 FROM users u WHERE u.user_id = br.created_by)
      AND NOT EXISTS (
        SELECT 1 FROM branch_owners bo
        JOIN users u ON u.user_id = bo.user_id
        WHERE bo.branch_id = br.branch_id
      )
    ORDER BY kind, id
    LIMIT 100
  `);
  if (result.rows.length === 0) return;
  const failures = result.rows.map((row) => `${String(row.kind)}:${String(row.id)}`).join(', ');
  throw new MigrationError(
    `RBAC migration cannot attribute primary owners: ${failures}. No existing owner, creator, or admin/superadmin is available. Preserve the data: explicitly attribute each resource to a real user in this database using board_owners/branch_owners, then retry the offline migration. A zero-user database requires an operator identity/ownership decision; do not delete data to bypass this check.`,
    { code: OWNER_ATTRIBUTION_SQLSTATE }
  );
}

function getRootCause(error: unknown): unknown {
  let current = error;
  while (current instanceof Error && current.cause) {
    current = current.cause;
  }
  return current;
}

/**
 * Check if migrations tracking table exists (dialect-aware)
 */
async function hasMigrationsTable(db: Database): Promise<boolean> {
  try {
    if (isSQLiteDatabase(db)) {
      const result = await db.run(sql`
        SELECT name FROM sqlite_master
        WHERE type='table' AND name='__drizzle_migrations'
      `);
      return result.rows.length > 0;
    } else if (isPostgresDatabase(db)) {
      const result = await db.execute(sql`
        SELECT tablename FROM pg_tables
        WHERE schemaname = 'drizzle' AND tablename = '__drizzle_migrations'
      `);
      return result.length > 0;
    }
    return false;
  } catch (error) {
    const rootCause = getRootCause(error);
    const rootMsg =
      rootCause !== error
        ? ` (root cause: ${rootCause instanceof Error ? rootCause.message : String(rootCause)})`
        : '';
    throw new MigrationError(
      `Failed to check migrations table: ${error instanceof Error ? error.message : String(error)}${rootMsg}`,
      error
    );
  }
}

/**
 * Bootstrap existing databases to use Drizzle migrations
 *
 * For databases created before the migration system:
 * - Creates __drizzle_migrations table
 * - Marks baseline migration as applied
 * - Allows future migrations to run normally
 *
 * Safe to run multiple times (idempotent).
 */
async function _bootstrapMigrations(db: Database): Promise<void> {
  try {
    console.log('🔧 Bootstrapping migration tracking...');

    const hasTable = await hasMigrationsTable(db);
    if (hasTable) {
      console.log('✅ Already bootstrapped (migrations table exists)');
      return;
    }

    // Create migrations table (Drizzle's schema)
    // This bootstrap function is only called for SQLite databases
    if (!isSQLiteDatabase(db)) {
      throw new MigrationError('Bootstrap is only supported for SQLite databases');
    }
    await db.run(sql`
      CREATE TABLE __drizzle_migrations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `);

    // Mark baseline migration as applied
    // This hash comes from drizzle/meta/_journal.json: "tag": "0000_pretty_mac_gargan"
    const baselineHash = '0000_pretty_mac_gargan';
    await db.run(sql`
      INSERT INTO __drizzle_migrations (hash, created_at)
      VALUES (${baselineHash}, ${Date.now()})
    `);

    console.log('✅ Bootstrap complete!');
    console.log('   Baseline migration marked as applied');
    console.log('   Future migrations will run normally');
  } catch (error) {
    throw new MigrationError(
      `Bootstrap failed: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}

/**
 * Get migrations folder path (dialect-aware)
 */
function getMigrationsFolder(db: Database): string {
  const __filename = fileURLToPath(import.meta.url);
  const __dirname = dirname(__filename);
  const dialect = isSQLiteDatabase(db) ? 'sqlite' : 'postgres';

  // tsup can place this module at an entry root or under db/, while source
  // execution places it under src/db/. Resolve by the shipped data instead of
  // inferring a topology from directory names; this also supports @agor/core
  // as a normal bundled dependency rather than a postinstall-created symlink.
  const candidates = [
    join(__dirname, 'drizzle', dialect),
    join(__dirname, '..', 'drizzle', dialect),
    join(__dirname, '../..', 'drizzle', dialect),
  ];
  return (
    candidates.find((candidate) => existsSync(join(candidate, 'meta', '_journal.json'))) ??
    candidates[0]
  );
}

/**
 * Check migration status and return pending migrations
 *
 * Uses the same timestamp-based logic as Drizzle's migrator:
 * - Gets the max created_at (= folderMillis) from __drizzle_migrations
 * - A migration is "pending" if its journal `when` timestamp > max applied timestamp
 *
 * This matches Drizzle's actual check (drizzle-orm/migrator.js), which compares
 * folderMillis against the last applied migration's created_at, NOT hashes.
 * Hash-based checking breaks when migration files are modified after being applied.
 *
 * `dbAheadOfBinary` is true when the database's max applied migration timestamp
 * is NEWER than the newest entry in this binary's local journal — i.e. the
 * database was migrated by a newer release than the one running now. This is the
 * inverse of `hasPending` (binary ahead of DB) and cannot be detected from the
 * journal alone, so consumers that require a complete, matching schema (e.g.
 * tenant deletion) must check it explicitly.
 *
 * @returns Object with hasPending flag and list of pending migration tags
 */
export async function checkMigrationStatus(db: Database): Promise<{
  hasPending: boolean;
  pending: string[];
  applied: string[];
  dbAheadOfBinary: boolean;
  /** Present when runMigrations will first rewind fork main's retired order. */
  ledgerRewind?: RetiredForkMainOrderRewind;
}> {
  try {
    const migrationsFolder = getMigrationsFolder(db);

    // Read expected migrations from journal
    const journalPath = join(migrationsFolder, 'meta', '_journal.json');
    const { readFile } = await import('node:fs/promises');
    const journalContent = await readFile(journalPath, 'utf-8');
    const journal = JSON.parse(journalContent);
    const journalEntries: { tag: string; when: number }[] = journal.entries.map(
      (e: { tag: string; when: number }) => ({ tag: e.tag, when: e.when })
    );
    const journalMaxWhen = journalEntries.reduce((max, e) => Math.max(max, e.when), 0);

    // Get max applied timestamp from database (Drizzle's watermark)
    const hasTable = await hasMigrationsTable(db);
    if (!hasTable) {
      return {
        hasPending: true,
        pending: journalEntries.map((e) => e.tag),
        applied: [],
        dbAheadOfBinary: false,
      };
    }

    // A ledger that ran fork main's retired order is reported as it will be
    // after runMigrations rewinds it, so status shows the slice that replays.
    const dialect = getDatabaseInstanceDialect(db);
    const rewind = planRetiredForkMainOrderRewind(
      dialect,
      journalEntries,
      await readMigrationLedger(db, RETIRED_FORK_MAIN_ORDER[dialect].from)
    );
    const maxAppliedMillis = await readMigrationWatermark(db, rewind?.rewindFrom);

    return {
      ...classifyMigrationWatermark(journalEntries, maxAppliedMillis, journalMaxWhen),
      ...(rewind ? { ledgerRewind: rewind } : {}),
    };
  } catch (error) {
    const rootCause = getRootCause(error);
    const rootMsg =
      rootCause !== error
        ? ` (root cause: ${rootCause instanceof Error ? rootCause.message : String(rootCause)})`
        : '';
    throw new MigrationError(
      `Failed to check migration status: ${error instanceof Error ? error.message : String(error)}${rootMsg}`,
      error
    );
  }
}

/** Pure form of Drizzle's timestamp-only status comparison. */
export function classifyMigrationWatermark(
  journalEntries: ReadonlyArray<{ tag: string; when: number }>,
  maxAppliedMillis: number,
  journalMaxWhen = journalEntries.reduce((max, entry) => Math.max(max, entry.when), 0)
): {
  hasPending: boolean;
  pending: string[];
  applied: string[];
  dbAheadOfBinary: boolean;
} {
  // Mirror Drizzle's logic: pending if folderMillis > last applied created_at.
  const pending = journalEntries
    .filter((entry) => entry.when > maxAppliedMillis)
    .map((entry) => entry.tag);
  const applied = journalEntries
    .filter((entry) => entry.when <= maxAppliedMillis)
    .map((entry) => entry.tag);

  return {
    hasPending: pending.length > 0,
    pending,
    applied,
    // This is the daemon downgrade fence: a database migrated past every
    // watermark known by the binary is unsafe for that binary to interpret.
    dbAheadOfBinary: maxAppliedMillis > journalMaxWhen,
  };
}

async function readMigrationWatermark(db: Database, below?: number): Promise<number> {
  const bound = below === undefined ? sql`` : sql` WHERE created_at < ${below}`;
  if (isSQLiteDatabase(db)) {
    const result = await db.run(
      sql`SELECT MAX(created_at) as max_ts FROM __drizzle_migrations${bound}`
    );
    const row = result.rows[0] as Record<string, unknown> | undefined;
    return row ? Number(row.max_ts ?? 0) : 0;
  }
  if (isPostgresDatabase(db)) {
    const result = await db.execute(
      sql`SELECT MAX(created_at) as max_ts FROM drizzle.__drizzle_migrations${bound}`
    );
    const row = result[0] as Record<string, unknown> | undefined;
    return row ? Number(row.max_ts ?? 0) : 0;
  }
  return 0;
}

async function readMigrationLedger(
  db: Database,
  from: number
): Promise<Array<{ hash: string; created_at: number }>> {
  const rows = isSQLiteDatabase(db)
    ? (
        await db.run(
          sql`SELECT hash, created_at FROM __drizzle_migrations WHERE created_at >= ${from} ORDER BY created_at, id`
        )
      ).rows
    : isPostgresDatabase(db)
      ? await db.execute(
          sql`SELECT hash, created_at FROM drizzle.__drizzle_migrations WHERE created_at >= ${from} ORDER BY created_at, id`
        )
      : [];
  return (rows as unknown as Array<Record<string, unknown>>).map((row) => ({
    hash: String(row.hash),
    created_at: Number(row.created_at),
  }));
}

/**
 * Fork main briefly journalled `9028_branch_front_desk_sessions` and then
 * `9029_profile_image_galleries` in the two slots a deployed amin_dev database
 * had already used for `9028_profile_image_galleries` and
 * `0113_callback_ownership_reconciliation`. The journal now matches that
 * deployed history, so a database that ran fork main's order records both slots
 * as applied without having run what the journal now puts there: profile
 * images (if it stopped after front desk) and callback storage. Drizzle compares
 * only watermarks, so it would skip them silently.
 *
 * Such a ledger is recognised solely by the Drizzle hashes (sha256 of the SQL
 * file) of the two retired files. Those files no longer exist, so the hashes can
 * never drift. The repair rewinds the ledger to just below the first slot and
 * lets Drizzle replay the slice above it. Every migration in that slice is
 * conditional, and the Postgres ones verify the shape they leave, so replaying
 * over objects fork main already created is a no-op or a loud failure. Anything
 * else recorded in the range is refused rather than guessed at.
 */
export const RETIRED_FORK_MAIN_ORDER: Readonly<
  Record<
    DatabaseDialect,
    {
      from: number;
      retired: ReadonlyArray<{ tag: string; createdAt: number; hash: string }>;
    }
  >
> = {
  postgresql: {
    from: 1790129000214,
    retired: [
      {
        tag: '9028_branch_front_desk_sessions',
        createdAt: 1790129000214,
        hash: '5fa3bcbba7381b5e6941810c3bd662b739e79ce5ebbedcd1dd9bbe00d20a0b2a',
      },
      {
        tag: '9029_profile_image_galleries',
        createdAt: 1790129000215,
        hash: '41bf69d213d0b45f50534ad5e28f0e817d98b93446d5a8f1b5cc0d0edc8d8e4b',
      },
    ],
  },
  sqlite: {
    from: 1790129000213,
    retired: [
      {
        tag: '9028_branch_front_desk_sessions',
        createdAt: 1790129000213,
        hash: 'a8e582017fa2bc19f34bae4622ffecd8116bef74ae2eeda7e5fe11bb385a3b32',
      },
      {
        tag: '9029_profile_image_galleries',
        createdAt: 1790129000214,
        hash: 'e178d8927f126b90f5db70934e0e3d5fbefcc9666e66f129674943008e89b70e',
      },
    ],
  },
};

/** The journalled slice a rewind replays; each entry is conditional. */
const REPLAYABLE_AFTER_RETIRED_FORK_MAIN_ORDER: ReadonlySet<string> = new Set([
  '9028_profile_image_galleries',
  '0113_callback_ownership_reconciliation',
  '0114_restore_session_indexes',
  '9030_branch_front_desk_sessions',
]);

export interface RetiredForkMainOrderRewind {
  /** Ledger rows at or above this `created_at` are removed before migrating. */
  rewindFrom: number;
  /** Retired tags the ledger recorded, for the operator log. */
  retired: string[];
}

/**
 * Pure planner for the retired fork-main order. `ledger` holds every row at or
 * above `RETIRED_FORK_MAIN_ORDER[dialect].from`, ordered by `created_at`.
 * Returns null when no retired row is present; throws when one is present
 * alongside anything the rewind could not safely replay.
 */
export function planRetiredForkMainOrderRewind(
  dialect: DatabaseDialect,
  journalEntries: ReadonlyArray<{ tag: string; when: number }>,
  ledger: ReadonlyArray<{ hash: string; created_at: number }>
): RetiredForkMainOrderRewind | null {
  const order = RETIRED_FORK_MAIN_ORDER[dialect];
  const retiredByHash = new Map(order.retired.map((entry) => [entry.hash, entry]));
  const rows = ledger.filter((row) => row.created_at >= order.from);
  if (!rows.some((row) => retiredByHash.has(row.hash))) return null;

  const replayable = new Set(
    journalEntries
      .filter((entry) => REPLAYABLE_AFTER_RETIRED_FORK_MAIN_ORDER.has(entry.tag))
      .map((entry) => entry.when)
  );
  const retired: string[] = [];
  const unrecognized: string[] = [];
  for (const row of rows) {
    const entry = retiredByHash.get(row.hash);
    if (entry ? entry.createdAt === row.created_at : replayable.has(row.created_at)) {
      if (entry) retired.push(entry.tag);
    } else {
      unrecognized.push(`${row.created_at}:${row.hash.slice(0, 12)}`);
    }
  }
  if (rows[0]?.hash !== order.retired[0]!.hash || unrecognized.length > 0) {
    throw new MigrationError(
      `Migration ledger records fork main's retired front-desk/profile-image order (${retired.join(', ')}) ` +
        `but not in a shape this binary can replay${unrecognized.length > 0 ? ` (unrecognized rows: ${unrecognized.join(', ')})` : ''}. ` +
        'Refusing to migrate; restore a backup or reconcile the ledger by hand ' +
        '(context/guides/creating-database-migrations.md).'
    );
  }
  return { rewindFrom: order.from, retired };
}

async function rewindMigrationLedger(db: Database, from: number): Promise<void> {
  if (isSQLiteDatabase(db)) {
    await db.run(sql`DELETE FROM __drizzle_migrations WHERE created_at >= ${from}`);
  } else if (isPostgresDatabase(db)) {
    await db.execute(sql`DELETE FROM drizzle.__drizzle_migrations WHERE created_at >= ${from}`);
  }
}

/**
 * Run all pending database migrations
 *
 * Uses Drizzle's built-in migration system:
 * - Reads SQL files from drizzle/ folder
 * - Tracks applied migrations in __drizzle_migrations table
 * - Runs migrations in transaction (auto-rollback on failure)
 *
 * Safe to call multiple times - only runs pending migrations.
 *
 * For existing databases (created before migration system):
 * - Automatically bootstraps migration tracking
 * - Marks baseline migration as applied
 */
export async function runMigrations(
  db: Database,
  options: RunMigrationsOptions = {}
): Promise<void> {
  try {
    console.log('Running database migrations...');

    const dialect = getDatabaseInstanceDialect(db);
    const migrationsFolder = getMigrationsFolder(db);
    console.log(`Using migrations folder: ${migrationsFolder}`);
    console.log(`Database dialect: ${dialect === 'sqlite' ? 'sqlite' : 'postgres'}`);

    const status = await checkMigrationStatus(db);
    if (options.allowOfflineCutover !== true) {
      const offlineMigrations = pendingOfflineCutoverMigrations(dialect, status);
      if (offlineMigrations.length > 0) {
        throw new OfflineMigrationCutoverRequiredError(offlineMigrations);
      }
    }

    if (
      dialect === 'sqlite' &&
      status.applied.length > 0 &&
      status.pending.includes('0098_board_branch_capability_policies')
    ) {
      await preflightSQLiteCapabilityPolicyOwners(db);
    }

    if (status.ledgerRewind) {
      console.warn(
        `⚠️  Migration ledger recorded fork main's retired order (${status.ledgerRewind.retired.join(', ')}). ` +
          `Rewinding it below ${status.ledgerRewind.rewindFrom} so the reconciled migrations replay; each is conditional.`
      );
      // Not atomic with the replay below, but convergent: if the replay fails,
      // the ledger stays rewound and the next run replays the same slice.
      await rewindMigrationLedger(db, status.ledgerRewind.rewindFrom);
    }

    // Drizzle handles everything:
    // 1. Creates __drizzle_migrations table if needed
    // 2. Checks which migrations are pending
    // 3. Runs them in order within transaction
    // 4. Updates tracking table
    if (isSQLiteDatabase(db)) {
      await migrateSQLite(db, { migrationsFolder });
    } else if (isPostgresDatabase(db)) {
      await migratePostgres(db, { migrationsFolder });
    } else {
      throw new MigrationError('Unknown database dialect');
    }

    console.log('✅ Migrations complete');
  } catch (error) {
    if (error instanceof OfflineMigrationCutoverRequiredError) throw error;
    console.error('❌ Migration failed:', sanitizeDbError(error));
    throw new MigrationError('Migration failed', error);
  }
}

/**
 * DEPRECATED: Use runMigrations() instead
 *
 * Kept for backwards compatibility during transition.
 * Will be removed in future version.
 */
export async function initializeDatabase(db: Database): Promise<void> {
  console.warn('⚠️  initializeDatabase() is deprecated. Use runMigrations() instead.');
  await runMigrations(db);
}

/**
 * Seed initial data (default board only).
 *
 * The caller must provide the real User that becomes the immutable primary
 * owner. Fresh-install setup therefore creates/projects the first User before
 * seeding the default Board.
 *
 * Admin users are NOT created here. They are created either by `agor init`
 * (interactive) or by `bootstrapFirstRunAdmin` on first daemon start (default
 * admin with generated password).
 */
export async function seedInitialDataInTransaction(
  db: Database,
  createdBy: string
): Promise<number> {
  const { generateId } = await import('../lib/ids');
  const now = new Date();
  const tenantId = getCurrentTenantId();
  const boardId = generateId();
  const inserted = await insert(db, boards)
    .values({
      board_id: boardId,
      name: 'Main Board',
      slug: 'default',
      created_at: now,
      updated_at: now,
      created_by: createdBy,
      primary_owner_user_id: createdBy,
      data: {
        description: 'Main board for all sessions',
        sessions: [],
        color: '#1677ff',
        icon: '⭐',
      },
      ...(isPostgresDatabase(db) && tenantId ? { tenant_id: String(tenantId) } : {}),
    })
    .onConflictDoNothing()
    .run();
  if (inserted.rowsAffected > 0) {
    const { CapabilityPolicyRepository } = await import('./repositories/capability-policies');
    await new CapabilityPolicyRepository(db).initializeBoardInTransaction(
      db,
      boardId as import('@agor/core/types').BoardID,
      createdBy as import('@agor/core/types').UserID,
      // Members see the shared canvas; branch access for Others is granted explicitly.
      { shared: true }
    );
  }
  return inserted.rowsAffected;
}

export async function seedInitialData(db: Database, createdBy: string): Promise<void> {
  try {
    // Insert atomically instead of using a read-then-write check. Multiple HA
    // daemons can reach first-run seeding together, and the unique tenant/slug
    // constraint is the correctness fence for that race.
    const seedOnce = () =>
      runDatabaseTransaction(db, (tx) => seedInitialDataInTransaction(tx, createdBy), {
        sqliteImmediate: true,
      });

    // Two first-start daemons can both reach SQLite before either has claimed
    // the slug. BEGIN IMMEDIATE gives the transaction the right correctness
    // boundary; bounded busy retries let the loser observe the winning row and
    // converge through ON CONFLICT rather than failing startup.
    let result: Awaited<ReturnType<typeof seedOnce>> | undefined;
    for (let attempt = 0; attempt < (isSQLiteDatabase(db) ? 10 : 1); attempt += 1) {
      try {
        result = await seedOnce();
        break;
      } catch (error) {
        const root = getRootCause(error) as { code?: string; message?: string };
        const busy =
          root?.code === 'SQLITE_BUSY' ||
          /SQLITE_BUSY|database is locked/i.test(root?.message ?? '');
        if (!busy || attempt === 9) throw error;
        await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)));
      }
    }
    if (result === undefined) {
      throw new MigrationError('Failed to seed initial data after SQLite busy retries');
    }

    if (result > 0) {
      console.log('✅ Main Board created');
    }
  } catch (error) {
    throw new MigrationError(
      `Failed to seed initial data: ${error instanceof Error ? error.message : String(error)}`,
      error
    );
  }
}
