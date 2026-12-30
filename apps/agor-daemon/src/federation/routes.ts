import { type AgorConfig, resolveMultiTenancyConfig } from '@agor/core/config';
import type { TenantScopeAwareDatabase } from '@agor/core/db';
import {
  type AuthenticatedParams,
  type Branch,
  type HookContext,
  type PowerAdmissionStatus,
  type Repo,
  ROLES,
} from '@agor/core/types';
import { createTenantScopedAuthenticatedRouteRegistrar } from '../utils/tenant-authenticated-route.js';
import { type FederationClientFactory, FederationService } from './service.js';

/** Fork-only LAN federation service paths. All admin-only, all identity-only (they call peers). */
export const FEDERATION_SERVICE_PATHS = {
  peers: 'federation-peers',
  peerTest: 'federation-peers/:id/test',
  capacity: 'federation/capacity',
  dispatch: 'federation/dispatch',
  links: 'federation-session-links',
} as const;

export interface RegisterFederationRoutesContext {
  // biome-ignore lint/suspicious/noExplicitAny: Feathers app type is complex and varies
  app: any;
  db: TenantScopeAwareDatabase;
  config: AgorConfig;
  jwtSecret: string;
  requireAuth: (context: HookContext) => Promise<HookContext>;
  powerAdmission: () => PowerAdmissionStatus;
  clientFactory?: FederationClientFactory;
}

const admin = (action: string) => ({ role: ROLES.ADMIN, action });

export function registerFederationRoutes(ctx: RegisterFederationRoutesContext): FederationService {
  const { app } = ctx;
  const service = new FederationService({
    db: ctx.db,
    powerAdmission: ctx.powerAdmission,
    outboundAllowed: resolveMultiTenancyConfig(ctx.config).mode === 'static',
    clientFactory: ctx.clientFactory,
    local: {
      getBranch: (branchId, params) =>
        app.service('branches').get(branchId, params) as Promise<Branch>,
      getRepo: (repoId, params) => app.service('repos').get(repoId, params) as Promise<Repo>,
    },
  });
  // No request-long tenant transaction: peer calls are network I/O. Every
  // database access opens its own short tenant unit through TenantBoundDataAccess.
  const registerFederationAuthenticatedRoute = createTenantScopedAuthenticatedRouteRegistrar({
    db: ctx.db,
    config: ctx.config,
    jwtSecret: ctx.jwtSecret,
    transaction: false,
  });

  registerFederationAuthenticatedRoute(
    app,
    '/federation-peers',
    {
      find: () => service.listPeers(),
      get: (id: string) => service.getPeer(id),
      create: (data: unknown, params: AuthenticatedParams) => service.createPeer(data, params),
      patch: (id: string, data: unknown) => service.patchPeer(id, data),
      remove: (id: string) => service.removePeer(id),
    },
    {
      find: admin('list federation peers'),
      get: admin('view federation peers'),
      create: admin('add federation peers'),
      patch: admin('update federation peers'),
      remove: admin('remove federation peers'),
    },
    ctx.requireAuth
  );

  registerFederationAuthenticatedRoute(
    app,
    '/federation-peers/:id/test',
    {
      create: (_data: unknown, params: AuthenticatedParams & { route?: { id?: string } }) => {
        const peerId = params.route?.id;
        if (!peerId) throw new Error('Peer id is required');
        return service.testPeer(peerId);
      },
    },
    { create: admin('test federation peers') },
    ctx.requireAuth
  );

  registerFederationAuthenticatedRoute(
    app,
    '/federation/capacity',
    { find: () => service.localCapacity() },
    { find: admin('read host capacity') },
    ctx.requireAuth
  );

  registerFederationAuthenticatedRoute(
    app,
    '/federation/dispatch',
    {
      create: (data: unknown, params: AuthenticatedParams) => service.dispatch(data, params),
    },
    { create: admin('dispatch sessions to federation peers') },
    ctx.requireAuth
  );

  registerFederationAuthenticatedRoute(
    app,
    '/federation-session-links',
    {
      find: (params: AuthenticatedParams) =>
        service.listLinks((params.query ?? {}) as Record<string, unknown>),
    },
    { find: admin('list federation session links') },
    ctx.requireAuth
  );

  // Literal paths above keep the realtime source scan honest; this loop fails
  // at boot if FEDERATION_SERVICE_PATHS ever drifts from them.
  // Nothing here is broadcast: the API key hint and remote IDs are admin-only,
  // and the UI refetches links on an interval.
  for (const path of Object.values(FEDERATION_SERVICE_PATHS)) {
    app.service(path).publish(() => []);
  }
  return service;
}
