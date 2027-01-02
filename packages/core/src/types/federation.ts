import type { BoardID, BranchID, UserID, UUID } from './id';

/**
 * Fork-only LAN federation between two Agor daemons. See
 * `context/concepts/federation.md`. A peer is another daemon this tenant may
 * hand work to; a session link records one Session dispatched onto a peer.
 */
export type FederationPeerID = UUID;
export type FederationSessionLinkID = UUID;

/** Host load as reported by `GET /federation/capacity`. */
export interface FederationCapacity {
  hostname: string;
  platform: string;
  cpu_count: number;
  /** 1, 5 and 15 minute load averages (zero on platforms without loadavg). */
  loadavg: [number, number, number];
  /** 1-minute load average divided by CPU count. */
  load_per_cpu: number;
  total_mem_bytes: number;
  free_mem_bytes: number;
  running_tasks: number;
  power: { held: boolean; state: string; reason: string };
  observed_at: string;
}

/** Outcome of the most recent peer probe. Never carries the peer API key. */
export interface FederationPeerStatus {
  ok: boolean;
  checked_at: string;
  error_code?: FederationErrorCode;
  error?: string;
  capacity?: FederationCapacity;
  /** Result per configured address, primary first. Absent on rows from older builds. */
  addresses?: FederationAddressStatus[];
}

/** Unauthenticated `/health` probe of one configured peer address. */
export interface FederationAddressStatus {
  base_url: string;
  ok: boolean;
  /** The address this daemon used for the peer when the test finished. */
  in_use: boolean;
  error_code?: FederationErrorCode;
  error?: string;
}

/** Alternate addresses a peer may have in addition to its primary base_url. */
export const MAX_FEDERATION_ALTERNATE_URLS = 5;

export const FEDERATION_ERROR_CODES = [
  'unreachable',
  'unauthorized',
  'bad_response',
  'repo_not_found',
  'board_not_found',
  'branch_failed',
  'session_failed',
  'remote_error',
] as const;
export type FederationErrorCode = (typeof FEDERATION_ERROR_CODES)[number];

/** Public peer projection: the API key is write-only and never returned. */
export interface FederationPeer {
  peer_id: FederationPeerID;
  name: string;
  /** Primary address of the peer daemon. */
  base_url: string;
  /** Ordered fallback addresses of the same daemon, tried after base_url. */
  alternate_base_urls: string[];
  /**
   * The configured address that last answered, from daemon memory. Null before
   * the first contact after a restart and while no address answers.
   */
  active_base_url: string | null;
  /** Browser-facing UI origin of the peer; links fall back to the address in use. */
  ui_url: string | null;
  /** Board on the peer that dispatched branches are placed on. */
  remote_board_id: string | null;
  enabled: boolean;
  /** Last four characters of the stored key, for recognition only. */
  api_key_hint: string | null;
  created_by: UserID;
  created_at: string;
  updated_at: string;
  last_seen_at: string | null;
  last_status: FederationPeerStatus | null;
}

export interface FederationPeerCreate {
  name: string;
  base_url: string;
  alternate_base_urls?: string[];
  api_key: string;
  ui_url?: string | null;
  remote_board_id?: string | null;
  enabled?: boolean;
}

export type FederationPeerPatch = Partial<FederationPeerCreate>;

/**
 * Mirrored remote status. `dispatched` until the first poll; then the remote
 * Task status; `unreachable` while the peer cannot be polled (retried).
 */
export type FederationLinkStatus =
  | 'dispatched'
  | 'queued'
  | 'created'
  | 'dispatching'
  | 'running'
  | 'stopping'
  | 'awaiting_permission'
  | 'awaiting_input'
  | 'timed_out'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'unreachable'
  | 'unknown';

/** Remote Task states after which a link stops polling. */
export const FEDERATION_TERMINAL_LINK_STATUSES: ReadonlySet<FederationLinkStatus> = new Set([
  'completed',
  'failed',
  'stopped',
  'timed_out',
]);

export interface FederationSessionLink {
  link_id: FederationSessionLinkID;
  peer_id: FederationPeerID;
  local_branch_id: BranchID | null;
  local_board_id: BoardID | null;
  remote_repo_id: string;
  remote_branch_id: string;
  remote_session_id: string;
  remote_task_id: string | null;
  /** Peer UI URL of the remote Session, rebuilt on read for the peer address in use. */
  remote_url: string;
  title: string | null;
  status: FederationLinkStatus;
  last_error: string | null;
  created_by: UserID;
  created_at: string;
  updated_at: string;
  last_polled_at: string | null;
  next_poll_at: string | null;
  /** When the remote Task was first seen in a terminal state. */
  terminal_at: string | null;
  /** Remote branch cleanup on the peer; null until the link is terminal. */
  cleanup_state: FederationCleanupState | null;
  /** Why cleanup is waiting, kept, or how it finished. Bounded and redacted. */
  cleanup_reason: string | null;
  cleanup_attempts: number;
  cleaned_at: string | null;
}

/**
 * Remote branch cleanup, owned by the origin. `pending`: waiting for the
 * terminal window or retrying; `kept`: held because the remote branch may hold
 * work (pull request, commits, later activity); `cleaned`: archived on the
 * peer, or already gone there. The origin never deletes anything locally.
 */
export const FEDERATION_CLEANUP_STATES = ['pending', 'kept', 'cleaned'] as const;
export type FederationCleanupState = (typeof FEDERATION_CLEANUP_STATES)[number];

/**
 * Peer-side marker written into `custom_context` of a branch created for a
 * federation dispatch, so the receiving daemon can archive it when idle.
 */
export const FEDERATION_DISPATCH_CONTEXT_KEY = 'federation_dispatch';
export interface FederationDispatchMarker {
  received_at: string;
}

export interface FederationDispatchRequest {
  peer_id: FederationPeerID;
  /** Local branch whose repo (by remote URL) and git ref seed the remote branch. */
  branch_id: BranchID;
  prompt: string;
  /** Remote branch directory name; defaults to the local branch name. */
  remote_branch_name?: string;
  /** Base ref on the peer; defaults to the local branch's git ref. */
  source_branch?: string;
  title?: string;
  agentic_tool?: string;
}
