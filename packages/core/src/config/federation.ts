import type { AgorConfig, AgorFederationSettings } from './types';

/** Origin: archive a terminal link's remote branch on the peer after this long. */
export const DEFAULT_FEDERATION_REMOTE_CLEANUP_AFTER_HOURS = 24;
/** Origin: a remote branch held for a PR, commits, or later activity is archived after this long. */
export const DEFAULT_FEDERATION_REMOTE_KEEP_MAX_DAYS = 7;
/** Peer: archive a branch received for a dispatch once its Sessions have been idle this long. */
export const DEFAULT_FEDERATION_RECEIVED_IDLE_CLEANUP_DAYS = 3;

export interface ResolvedFederationCleanupSettings {
  remoteCleanupAfterMs: number;
  remoteKeepMaxMs: number;
  receivedIdleCleanupMs: number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** Upper bound so a typo cannot overflow timestamps. */
const MAX_DAYS = 3650;

function positive(value: unknown, field: string, maxValue: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > maxValue) {
    throw new Error(`Config error: '${field}' must be a positive number of at most ${maxValue}`);
  }
  return value;
}

/** Validates and resolves `federation.*`, applying defaults. Throws on invalid values. */
export function resolveFederationCleanupSettings(
  settings: AgorFederationSettings | AgorConfig['federation'] | undefined
): ResolvedFederationCleanupSettings {
  const after =
    positive(
      settings?.remote_cleanup_after_hours,
      'federation.remote_cleanup_after_hours',
      MAX_DAYS * 24
    ) ?? DEFAULT_FEDERATION_REMOTE_CLEANUP_AFTER_HOURS;
  const keep =
    positive(settings?.remote_keep_max_days, 'federation.remote_keep_max_days', MAX_DAYS) ??
    DEFAULT_FEDERATION_REMOTE_KEEP_MAX_DAYS;
  const idle =
    positive(
      settings?.received_idle_cleanup_days,
      'federation.received_idle_cleanup_days',
      MAX_DAYS
    ) ?? DEFAULT_FEDERATION_RECEIVED_IDLE_CLEANUP_DAYS;
  return {
    remoteCleanupAfterMs: after * HOUR_MS,
    // A hold never ends before the ordinary cleanup window.
    remoteKeepMaxMs: Math.max(keep * DAY_MS, after * HOUR_MS),
    receivedIdleCleanupMs: idle * DAY_MS,
  };
}
