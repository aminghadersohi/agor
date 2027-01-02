import type { FederationAddressStatus, FederationPeer } from '@agor/core/types';
import {
  type FederationAddressSource,
  FederationPeerError,
  type FetchLike,
  readBoundedText,
} from './peer-client.js';

/** Probe deadline when a peer has alternates to fall through to. */
export const FEDERATION_PROBE_TIMEOUT_MS = 2_500;
/** With a single address there is nothing to fail over to, so allow a slow peer its usual time. */
export const FEDERATION_SOLO_PROBE_TIMEOUT_MS = 10_000;
/** How long a successful probe is trusted before the address is checked again. */
export const FEDERATION_ADDRESS_VERIFIED_MS = 15_000;
/** How long "no address answers" is remembered, so a page of links does not re-probe per link. */
export const FEDERATION_ADDRESS_DOWN_MS = 10_000;

const MAX_HEALTH_BYTES = 64 * 1024;

export type FederationPeerAddresses = Pick<
  FederationPeer,
  'peer_id' | 'base_url' | 'alternate_base_urls'
>;

interface Entry {
  /** Last address that worked; tried first even after a failure. */
  lastWorking: string | null;
  /** Set while lastWorking is believed reachable; cleared by a connection failure. */
  verifiedAt: number | null;
  down: { at: number; addresses: string; error: FederationPeerError } | null;
}

export interface FederationAddressBookOptions {
  fetch?: FetchLike;
  probeTimeoutMs?: number;
  soloProbeTimeoutMs?: number;
  now?: () => number;
}

/**
 * Chooses which configured address of a peer to call: the last one that worked,
 * then the primary, then the alternates, accepting the first whose
 * unauthenticated `/health` identifies an Agor daemon. The API key is not
 * available here, so nothing secret reaches an address that fails the check.
 *
 * In-memory and keyed by peer id (globally unique), so one instance is shared
 * by the routes and the poller.
 */
export class FederationAddressBook {
  private readonly entries = new Map<string, Entry>();
  private readonly fetchImpl: FetchLike;
  private readonly probeTimeoutMs: number;
  private readonly soloProbeTimeoutMs: number;
  private readonly now: () => number;

  constructor(options: FederationAddressBookOptions = {}) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.probeTimeoutMs = options.probeTimeoutMs ?? FEDERATION_PROBE_TIMEOUT_MS;
    this.soloProbeTimeoutMs = options.soloProbeTimeoutMs ?? FEDERATION_SOLO_PROBE_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
  }

  /** The address source a {@link FederationPeerClient} for this peer calls through. */
  sourceFor(peer: FederationPeerAddresses): FederationAddressSource {
    return {
      resolve: (options) => this.resolve(peer, options),
      connectionFailed: (address) => this.connectionFailed(peer.peer_id, address),
    };
  }

  /** The address in use, or null when unknown, unreachable, or no longer configured. */
  activeAddress(peer: FederationPeerAddresses): string | null {
    const verified = (this.entries.get(peer.peer_id)?.verifiedAt ?? null) !== null;
    return verified ? this.lastWorkingAddress(peer) : null;
  }

  /** The last address that worked, even if it has failed since. Null if none or removed. */
  lastWorkingAddress(peer: FederationPeerAddresses): string | null {
    const last = this.entries.get(peer.peer_id)?.lastWorking;
    return last && configuredAddresses(peer).includes(last) ? last : null;
  }

  /**
   * A verified address for the next call. `fresh` always probes: calls that
   * must never be replayed use it, since they cannot fail over afterwards.
   */
  async resolve(peer: FederationPeerAddresses, options: { fresh?: boolean } = {}): Promise<string> {
    const entry = this.entry(peer.peer_id);
    if (!options.fresh) {
      const active = this.activeAddress(peer);
      if (active && this.now() - (entry.verifiedAt ?? 0) < FEDERATION_ADDRESS_VERIFIED_MS) {
        return active;
      }
      if (
        entry.down?.addresses === addressKey(peer) &&
        this.now() - entry.down.at < FEDERATION_ADDRESS_DOWN_MS
      ) {
        throw entry.down.error;
      }
    }
    const errors: FederationPeerError[] = [];
    for (const address of this.candidates(peer)) {
      const error = await this.probe(address, this.timeoutFor(peer));
      if (!error) {
        this.markWorking(peer, address);
        return address;
      }
      errors.push(error);
    }
    throw this.markDown(peer, errors);
  }

  /** Probes every configured address (for Test), then records the one to use. */
  async probeAll(
    peer: FederationPeerAddresses
  ): Promise<Array<Omit<FederationAddressStatus, 'in_use'>>> {
    const addresses = configuredAddresses(peer);
    const errors = await Promise.all(
      addresses.map((address) => this.probe(address, this.timeoutFor(peer)))
    );
    const working = this.candidates(peer).find(
      (address) => errors[addresses.indexOf(address)] === null
    );
    if (working) this.markWorking(peer, working);
    else
      this.markDown(
        peer,
        errors.filter((error) => error !== null)
      );
    return addresses.map((address, index) => {
      const error = errors[index];
      return {
        base_url: address,
        ok: error === null,
        ...(error ? { error_code: error.code, error: error.message } : {}),
      };
    });
  }

  /** Forces a probe before the next call unless another address took over meanwhile. */
  connectionFailed(peerId: string, address: string): void {
    const entry = this.entries.get(peerId);
    if (entry?.lastWorking === address) entry.verifiedAt = null;
  }

  forget(peerId: string): void {
    this.entries.delete(peerId);
  }

  private entry(peerId: string): Entry {
    let entry = this.entries.get(peerId);
    if (!entry) {
      entry = { lastWorking: null, verifiedAt: null, down: null };
      this.entries.set(peerId, entry);
    }
    return entry;
  }

  private candidates(peer: FederationPeerAddresses): string[] {
    const configured = configuredAddresses(peer);
    // Null for an address removed from the peer: it is never called again.
    const last = this.lastWorkingAddress(peer);
    return last ? [...new Set([last, ...configured])] : configured;
  }

  private timeoutFor(peer: FederationPeerAddresses): number {
    return configuredAddresses(peer).length > 1 ? this.probeTimeoutMs : this.soloProbeTimeoutMs;
  }

  private markWorking(peer: FederationPeerAddresses, address: string): void {
    const entry = this.entry(peer.peer_id);
    entry.lastWorking = address;
    entry.verifiedAt = this.now();
    entry.down = null;
  }

  private markDown(
    peer: FederationPeerAddresses,
    errors: FederationPeerError[]
  ): FederationPeerError {
    const entry = this.entry(peer.peer_id);
    const error =
      errors.length === 1
        ? errors[0]
        : new FederationPeerError(
            'unreachable',
            `Peer is unreachable at all ${errors.length} configured addresses`
          );
    entry.verifiedAt = null;
    entry.down = { at: this.now(), addresses: addressKey(peer), error };
    return error;
  }

  /** Null when the address answers as an Agor daemon. Sends no credentials. */
  private async probe(address: string, timeoutMs: number): Promise<FederationPeerError | null> {
    try {
      const response = await this.fetchImpl(`${address}/health`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return new FederationPeerError(
          'bad_response',
          `Peer /health returned HTTP ${response.status}`
        );
      }
      const body = parseJson(await readBoundedText(response, MAX_HEALTH_BYTES));
      return body?.service === 'agor-daemon'
        ? null
        : new FederationPeerError('bad_response', 'Peer /health is not an Agor daemon');
    } catch (error) {
      if (error instanceof FederationPeerError) return error;
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      return new FederationPeerError(
        'unreachable',
        timedOut ? 'Peer did not respond in time' : 'Peer is unreachable'
      );
    }
  }
}

function parseJson(text: string): { service?: unknown } | null {
  try {
    return JSON.parse(text) as { service?: unknown } | null;
  } catch {
    return null;
  }
}

/** Primary first, then alternates in order. */
function configuredAddresses(peer: FederationPeerAddresses): string[] {
  return [...new Set([peer.base_url, ...peer.alternate_base_urls])];
}

function addressKey(peer: FederationPeerAddresses): string {
  return configuredAddresses(peer).join(' ');
}

/** Process-wide book: the routes and the link poller must agree on the address in use. */
export const sharedFederationAddressBook = new FederationAddressBook();
