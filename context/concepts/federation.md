# LAN federation (fork-only)

Two Agor daemons on one network can hand work to each other: when one host is busy, an admin (or a
coordinator agent) dispatches a prompt to a peer, which runs it as an ordinary Session on its own
branch. Either side can be the origin; each daemon simply registers the other as a peer.

This is deliberately small. There are no shared boards, no database or file sync, no repo cloning,
and no inbound connections: the origin daemon only ever calls out to the peer.

## Pieces

| Piece            | Where                                                         |
| ---------------- | ------------------------------------------------------------- |
| Tables (9037)    | `federation_peers`, `federation_session_links`                |
| Repository       | `packages/core/src/db/repositories/federation.ts`             |
| Peer client      | `apps/agor-daemon/src/federation/peer-client.ts`              |
| Service + routes | `apps/agor-daemon/src/federation/{service,routes}.ts`         |
| Status poller    | `apps/agor-daemon/src/federation/link-poller.ts`              |
| MCP tools        | `apps/agor-daemon/src/mcp/tools/federation.ts`                |
| UI               | Settings → Federation; branch-card cloud icon (`Run on peer`) |

## Wire contract

The peer is called only through surfaces it already exposes to an `agor_sk_` personal API key
(sent as `Authorization: Bearer`):

- `GET /health` (must report `service: agor-daemon`) and `GET /federation/capacity` (Test).
- `POST /mcp` stateless JSON-RPC `tools/call` (JSON or event-stream reply) for
  `agor_repos_list`, `agor_boards_list`, `agor_branches_create` (`waitForReady: true`),
  `agor_sessions_create`, and `agor_tasks_get`.

Dispatch: match the local repo on the peer by canonical remote identity (`host/owner/repo`,
case-insensitive, so ssh and https forms match); if absent, fail with `repo_not_found` (never
clone). Create a branch named after the local branch (auto-suffixed) from the local branch's git
ref (or `source_branch`) on the peer's configured board, or its first board. Start a Session with
the prompt, then write one local link row. The ref must exist on the shared remote.

Status: the poller (every 30s, polling only) calls `agor_tasks_get` for each due link and mirrors
the remote Task status. Terminal states (`completed`, `failed`, `stopped`, `timed_out`) stop
polling; an unreachable or disabled peer sets `unreachable` and backs off to 2 minutes; links stop
polling after 7 days regardless.

## Invariants

- **Admin-only.** Every federation route requires `admin`; MCP tools go through those routes.
  The peer key's owner must be an admin on the peer (it creates branches there).
- **The key is write-only.** Sealed with `encryptApiKey` (AGOR_MASTER_SECRET); responses carry
  only `api_key_hint` (last four characters). Remote error text is bounded and has `agor_sk_…`
  and URL userinfo redacted before it is stored or returned.
- **Single-tenant only for outbound calls.** Peer create/patch, Test, and dispatch refuse with
  `Forbidden` unless `multi_tenancy.mode` is `static`, and the poller starts only in static mode:
  a tenant admin on a shared daemon must not be able to make it call into the host's network.
  Listing and removing existing rows stay available.
- **Bounded peer calls.** Every request has a timeout (10s probe/poll, 60s session create, 180s
  branch create), refuses redirects (`redirect: 'error'`, so the bearer key never follows one),
  and reads at most 1 MiB of body. Peer URLs may be LAN or loopback but never link-local or
  instance-metadata hosts (literal check; admins configure peers, so DNS rebinding is out of
  scope).
- **No network inside a database unit.** Routes are `identity-only`
  (`createTenantScopedAuthenticatedRouteRegistrar({ transaction: false })`); every read/write
  opens its own short tenant unit through `TenantBoundDataAccess`.
- **Tenancy.** Both tables are tenant-owned with forced RLS. The poller discovers due links under
  the narrow `federation_link_discovery` system capability (a `FOR SELECT` policy exposing due
  rows only; peers are never visible to discovery) and re-enters the owning tenant for every read
  and write. Static single-tenant deployments read directly in that tenant.
- **Soft identities.** Links reference local branches/boards and remote IDs without foreign keys,
  so deleting a local branch never deletes the record of a remote Session. Removing a peer deletes
  its links but leaves remote Sessions running on the peer.
- **Nothing is broadcast.** All federation paths publish to no audience; the UI refetches on an
  interval through one shared store per client (`hooks/useFederation.ts`).

## Not done (by design or yet)

Shared boards, database/file sync, auto-cloning, peer-side authorization beyond an admin key,
pushing results back to the origin, cancelling a remote Session from the origin, and automatic
placement policy (coordinators decide using `agor_federation_capacity`).
