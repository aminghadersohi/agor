import type {
  FederationCapacity,
  FederationPeer,
  FederationPeerStatus,
  FederationSessionLink,
} from '@agor/core/types';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { FEDERATION_SERVICE_PATHS } from '../../federation/routes.js';
import type { McpContext } from '../server.js';
import { textResult } from '../server.js';

/**
 * Fork-only LAN federation tools. Every call goes through the admin-gated
 * federation services, so role checks live in one place; peer API keys are
 * never part of any result.
 */
export function registerFederationTools(server: McpServer, ctx: McpContext): void {
  const service = <T>(path: string) =>
    ctx.app.service(path) as unknown as {
      find(params: unknown): Promise<T>;
      create(data: unknown, params: unknown): Promise<T>;
    };

  server.registerTool(
    'agor_federation_peers_list',
    {
      description:
        'List LAN federation peers (other Agor daemons this one can hand work to), with enabled state, primary and alternate addresses (base_url, alternate_base_urls), the address currently in use (active_base_url; null when none has answered yet), last probe status per address and last observed capacity. Admin only. API keys are never returned.',
      annotations: { readOnlyHint: true },
      inputSchema: z.strictObject({}),
    },
    async () => {
      const peers = await service<FederationPeer[]>(FEDERATION_SERVICE_PATHS.peers).find(
        ctx.baseServiceParams
      );
      return textResult({ peers });
    }
  );

  server.registerTool(
    'agor_federation_capacity',
    {
      description:
        'Report host load (load average, free memory, active task count, power-policy hold) for this daemon and, live, for each enabled federation peer. Use it to decide whether to offload work with agor_federation_dispatch_session. Admin only.',
      annotations: { readOnlyHint: false },
      inputSchema: z.strictObject({
        includePeers: z
          .boolean()
          .optional()
          .describe('Probe each enabled peer live (default: true).'),
      }),
    },
    async (args) => {
      const local = await service<FederationCapacity>(FEDERATION_SERVICE_PATHS.capacity).find(
        ctx.baseServiceParams
      );
      if (args.includePeers === false) return textResult({ local, peers: [] });
      const peers = await service<FederationPeer[]>(FEDERATION_SERVICE_PATHS.peers).find(
        ctx.baseServiceParams
      );
      const probes = await Promise.all(
        peers
          .filter((peer) => peer.enabled)
          .map(async (peer) => {
            const status = await (
              ctx.app.service(FEDERATION_SERVICE_PATHS.peerTest) as unknown as {
                create(data: unknown, params: unknown): Promise<FederationPeerStatus>;
              }
            ).create({}, { ...ctx.baseServiceParams, route: { id: peer.peer_id } });
            return { peer_id: peer.peer_id, name: peer.name, status };
          })
      );
      return textResult({ local, peers: probes });
    }
  );

  server.registerTool(
    'agor_federation_dispatch_session',
    {
      description:
        'Hand a prompt to a federation peer. The peer must already have the same repository (matched by remote URL; repos are never cloned automatically). Creates a branch on the peer from the local branch git ref (or sourceBranch), starts a Session with the prompt, and records a link whose status this daemon polls. Returns the link with the peer UI URL. Admin only.',
      annotations: { readOnlyHint: false },
      inputSchema: z.strictObject({
        peerId: z.string().min(1).describe('Federation peer ID from agor_federation_peers_list'),
        branchId: z
          .string()
          .min(1)
          .describe('Local branch whose repository and git ref seed the remote branch'),
        prompt: z.string().min(1).describe('Initial prompt for the remote Session'),
        remoteBranchName: z
          .string()
          .optional()
          .describe('Branch name on the peer (default: the local branch name; auto-suffixed)'),
        sourceBranch: z
          .string()
          .optional()
          .describe('Base ref on the peer (default: the local branch git ref; must be pushed)'),
        title: z.string().optional().describe('Remote Session title'),
        agenticTool: z
          .string()
          .optional()
          .describe("Agentic tool on the peer (default: the peer key owner's primary agent)"),
      }),
    },
    async (args) => {
      const link = await service<FederationSessionLink>(FEDERATION_SERVICE_PATHS.dispatch).create(
        {
          peer_id: args.peerId,
          branch_id: args.branchId,
          prompt: args.prompt,
          ...(args.remoteBranchName ? { remote_branch_name: args.remoteBranchName } : {}),
          ...(args.sourceBranch ? { source_branch: args.sourceBranch } : {}),
          ...(args.title ? { title: args.title } : {}),
          ...(args.agenticTool ? { agentic_tool: args.agenticTool } : {}),
        },
        ctx.baseServiceParams
      );
      return textResult({
        link,
        note: 'Remote Session started on the peer. Its status is polled every 30s; list links in the board badge or re-read with agor_federation_peers_list.',
      });
    }
  );
}
