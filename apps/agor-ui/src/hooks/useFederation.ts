import type { AgorClient, FederationPeer, FederationSessionLink } from '@agor-live/client';
import { useCallback, useSyncExternalStore } from 'react';

/**
 * Fork LAN federation: one shared poll of peers and remote session links per
 * client, however many branch cards subscribe. Federation is admin-only, so a
 * 401/403 turns the store off for the rest of the page's life instead of
 * retrying. Polling only: the daemon mirrors remote status every 30s.
 */
export interface FederationSnapshot {
  /** False until the first successful read, and forever after a 403. */
  available: boolean;
  peers: FederationPeer[];
  links: FederationSessionLink[];
}

const POLL_MS = 30_000;
const EMPTY: FederationSnapshot = { available: false, peers: [], links: [] };

interface Store {
  snapshot: FederationSnapshot;
  listeners: Set<() => void>;
  timer: number | undefined;
  forbidden: boolean;
  inFlight: Promise<void> | null;
}

const stores = new WeakMap<AgorClient, Store>();

function storeFor(client: AgorClient): Store {
  let store = stores.get(client);
  if (!store) {
    store = {
      snapshot: EMPTY,
      listeners: new Set(),
      timer: undefined,
      forbidden: false,
      inFlight: null,
    };
    stores.set(client, store);
  }
  return store;
}

function isForbidden(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 401 || code === 403;
}

/** Refetch now (after a dispatch or a Settings change). Safe to call concurrently. */
export function refreshFederation(client: AgorClient): Promise<void> {
  const store = storeFor(client);
  if (store.forbidden) return Promise.resolve();
  if (store.inFlight) return store.inFlight;
  store.inFlight = (async () => {
    try {
      const [peers, links] = await Promise.all([
        client.service('federation-peers').find(),
        client.service('federation-session-links').find({ query: { $limit: 200 } }),
      ]);
      store.snapshot = { available: true, peers, links };
    } catch (error) {
      if (isForbidden(error)) {
        store.forbidden = true;
        store.snapshot = EMPTY;
        if (store.timer) window.clearInterval(store.timer);
        store.timer = undefined;
      }
      // Transient failures keep the last snapshot; the next poll retries.
    } finally {
      store.inFlight = null;
      for (const listener of store.listeners) listener();
    }
  })();
  return store.inFlight;
}

function subscribe(client: AgorClient, listener: () => void): () => void {
  const store = storeFor(client);
  store.listeners.add(listener);
  if (store.listeners.size === 1 && !store.forbidden) {
    void refreshFederation(client);
    store.timer = window.setInterval(() => void refreshFederation(client), POLL_MS);
  }
  return () => {
    store.listeners.delete(listener);
    if (store.listeners.size === 0 && store.timer) {
      window.clearInterval(store.timer);
      store.timer = undefined;
    }
  };
}

/** Shared federation snapshot. Pass `enabled: false` when the caller is known not to be an admin. */
export function useFederation(client: AgorClient | null, enabled: boolean): FederationSnapshot {
  const activeClient = enabled ? client : null;
  const subscribeToStore = useCallback(
    (listener: () => void) => (activeClient ? subscribe(activeClient, listener) : () => {}),
    [activeClient]
  );
  const getSnapshot = useCallback(
    () => (activeClient ? storeFor(activeClient).snapshot : EMPTY),
    [activeClient]
  );
  return useSyncExternalStore(subscribeToStore, getSnapshot, () => EMPTY);
}
