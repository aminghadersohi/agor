import type {
  FederationCapacity,
  FederationCleanupState,
  FederationLinkStatus,
} from '@agor-live/client';

const GiB = 1024 ** 3;

/** One-line capacity summary, e.g. "load 0.42/CPU · 18.2 GiB free · 2 running". */
export function formatPeerCapacity(capacity: FederationCapacity): string {
  const parts = [
    `load ${capacity.load_per_cpu.toFixed(2)}/CPU`,
    `${(capacity.free_mem_bytes / GiB).toFixed(1)} GiB free`,
    `${capacity.running_tasks} running`,
  ];
  if (capacity.power.held) parts.push(`power hold (${capacity.power.reason})`);
  return parts.join(' · ');
}

/** AntD Tag color for a mirrored remote status; the label is always shown too. */
export function linkStatusColor(status: FederationLinkStatus): string {
  switch (status) {
    case 'completed':
      return 'success';
    case 'failed':
    case 'timed_out':
      return 'error';
    case 'unreachable':
    case 'awaiting_permission':
    case 'awaiting_input':
      return 'warning';
    case 'running':
    case 'dispatching':
    case 'stopping':
      return 'processing';
    default:
      return 'default';
  }
}

const ACTIVE: ReadonlySet<FederationLinkStatus> = new Set([
  'dispatched',
  'queued',
  'created',
  'dispatching',
  'running',
  'stopping',
  'awaiting_permission',
  'awaiting_input',
  'unreachable',
]);

export function isActiveLinkStatus(status: FederationLinkStatus): boolean {
  return ACTIVE.has(status);
}

/** Remote branch cleanup on the peer, as shown in Settings → Federation. */
export function cleanupStateLabel(state: FederationCleanupState): string {
  switch (state) {
    case 'pending':
      return 'cleanup pending';
    case 'kept':
      return 'kept';
    case 'cleaned':
      return 'archived';
  }
}

export function cleanupStateColor(state: FederationCleanupState): string {
  switch (state) {
    case 'cleaned':
      return 'success';
    case 'kept':
      return 'warning';
    default:
      return 'default';
  }
}
