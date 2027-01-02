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
| Cleanup (9038)   | `terminal_at`, `cleanup_*`, `cleaned_at` on links             |
| Addresses (9039) | `alternate_base_urls` on peers                                |
| Repository       | `packages/core/src/db/repositories/federation.ts`             |
| Peer client      | `apps/agor-daemon/src/federation/peer-client.ts`              |
| Address book     | `apps/agor-daemon/src/federation/address-book.ts`             |
| Service + routes | `apps/agor-daemon/src/federation/{service,routes}.ts`         |
| Status poller    | `apps/agor-daemon/src/federation/link-poller.ts`              |
| Peer idle sweep  | `apps/agor-daemon/src/federation/received-sweep.ts`           |
| MCP tools        | `apps/agor-daemon/src/mcp/tools/federation.ts`                |
| UI               | Settings → Federation; branch-card cloud icon (`Run on peer`) |

## Wire contract

The peer is called only through surfaces it already exposes to an `agor_sk_` personal API key
(sent as `Authorization: Bearer`):

- `GET /health` **without the key**: must report `service: agor-daemon` before anything else is
  sent to that address (see Peer addresses).
- `GET /federation/capacity` (Test, `agor_federation_capacity`).
- `POST /mcp` stateless JSON-RPC `tools/call` (JSON or event-stream reply) for
  `agor_repos_list`, `agor_boards_list`, `agor_branches_create` (`waitForReady: true`),
  `agor_branches_update` (dispatch marker), `agor_sessions_create`, `agor_tasks_get`,
  `agor_branches_get`, and `agor_branches_archive` (cleanup).

Dispatch: match the local repo on the peer by canonical remote identity (`host/owner/repo`,
case-insensitive, so ssh and https forms match); if absent, fail with `repo_not_found` (never
clone). Create a branch named after the local branch from the local branch's git
ref (or `source_branch`) on the peer's configured board, or its first board.
Only an explicit archived-path conflict for the requested name permits another create with a
different name (`-2` through `-20`, sharing the original deadline and source ref). Disable peer
auto-suffixing: a live name must stop dispatch. Start a Session with the prompt, then write one local link row. The ref must exist on the shared remote.

Status: the poller (every 30s, polling only) calls `agor_tasks_get` for each due link and mirrors
the remote Task status. Terminal states (`completed`, `failed`, `stopped`, `timed_out`) stop status
polling, record `terminal_at`, and schedule cleanup; an unreachable or disabled peer sets
`unreachable` and backs off to 2 minutes; non-terminal links stop polling after 7 days regardless.

## Peer addresses

A peer that changes networks (a laptop at home, then on a VPN) has a primary `base_url` and up to 5
ordered `alternate_base_urls` of the **same daemon**. Alternates get the same validation as the
primary, are normalized, and drop duplicates of each other and of the primary. Peers without
alternates behave as before, apart from the unauthenticated health check.

`FederationAddressBook` picks the address for every caller (capacity, Test, dispatch, link poller,
cleanup), from one process-wide in-memory instance:

- **Order.** The last address that worked, then the primary, then the alternates. The first whose
  `GET /health` answers as an Agor daemon wins. Probes carry no key, refuse redirects, and time out
  after 2.5s (10s for a peer with one address, which has nothing to fall through to). It therefore
  stays on an alternate that still works after the primary returns.
- **Cache.** A verified address is reused for 15s, then checked again. Any call that gets no HTTP
  response marks it unverified, so the next call probes. "No address answers" is remembered for 10s
  so a page of links does not probe per link. After a restart the book is empty.
- **Failover.** Only a failure to connect (refused, unreachable, DNS, connect timeout) fails over.
  An HTTP response to an authenticated call, including 400, 401 and 5xx, is final, and so are a
  reset, a refused redirect, and an overall request timeout.
- **No replay.** Reads (an explicit allowlist in `peer-client.ts`) are retried once, and only if
  probing finds a different address. Every other tool, including branch and session create, is
  probed immediately before the call and sent at most once, even on a refused connection.
- **During selection**, an address that answers `/health` with an error or as something other than
  Agor is skipped, not treated as the peer's answer: it is probably another device.

Each poll tick also refreshes the address of enabled peers that have alternates, so the address
shown and the links below stay current when nothing else calls the peer.

**Session links.** `remote_url` is stored at dispatch but rebuilt on every read from the peer's
current config and the address that last worked, so links follow the peer. Before the first contact after a
restart, the address in use at the last Test is assumed, else the primary. `ui_url` is used as is
for the primary; for an alternate, its scheme, port and path are kept with the alternate's host (an
`https` UI therefore needs a certificate valid for that host). Without `ui_url`, links use the
daemon address. A page already open in the browser keeps the old link until its next refetch (30s).

**Remaining risk.** `/health` is a check against mistakes, not authentication: anything can claim
`service: agor-daemon`. Private addresses are reused across networks, so a device at the peer's
address on another network that imitates Agor, or another real Agor daemon there, would receive the
key. Over plain HTTP, anyone on the path can also read the key. The address is re-verified at most
15s before a call, so a move inside that window can send a read to an unverified device. Use `https`
or a VPN address where the network is not trusted, and revoke the key on the peer if in doubt.

## Cleanup of peer branches

The origin owns cleanup; the peer has a safety net. Nothing is ever deleted on the origin, and
neither side permanently deletes a branch: both archive it.

**Origin.** Cleanup reuses `next_poll_at`, so the 9037 discovery policy covers it unchanged. Once
`federation.remote_cleanup_after_hours` (default 24) have passed since `terminal_at`, the poller
reads the branch (`agor_branches_get`) and the dispatched Task's `git_state`, then decides
(`decideCleanup`, pure):

- Branch gone, or already archived: `cleaned` without a call (idempotent).
- Any Session on the branch busy (`running`, `stopping`, `awaiting_*`): `kept`, re-checked hourly,
  with no deadline. The peer's archive would refuse anyway.
- Held (`kept`, re-checked every 6h): the branch has a `pull_request_url`; the Task ended with
  commits beyond its start SHA, uncommitted (`-dirty`) changes, or no recorded end SHA; or a Session
  was active more than 10 minutes after the Task ended. The origin cannot see whether a pull
  request is merged or closed, or whether commits were pushed, so it treats all of these as possible
  work and holds until `federation.remote_keep_max_days` (default 7) after `terminal_at`, then
  archives. This is the conservative choice: it never archives early on missing information, and
  archiving is reversible on the peer.
- Otherwise: `agor_branches_archive` with no `filesystemAction`, which on the peer cleans the
  worktree when its repository cleanup policy and the key owner's access allow, and preserves the
  files otherwise. On success the link is `cleaned` with `cleaned_at`.

Errors (peer down, environment running, refused) keep the link `pending` with the redacted reason,
increment `cleanup_attempts`, and retry with back-off from 5 minutes doubling to 6 hours. Retrying
stops (`kept`, "gave up") 30 days after the keep window ends. Settings → Federation shows the state
and reason per link.

**Peer.** At dispatch the origin best-effort writes `custom_context.federation_dispatch =
{ received_at }` on the new branch (older peers may refuse; dispatch still succeeds). From the same
poll loop, at most hourly, the receiving daemon archives (as the branch's creator, through the
ordinary authorized archive route) every marked, unarchived branch whose Sessions are all idle and
whose latest Session or branch activity is older than `federation.received_idle_cleanup_days`
(default 3). A busy branch is skipped; a branch with a pull request URL waits for the keep window.
It cleans when the repository policy allows and preserves files otherwise. This covers origins that
went away. Static single-tenant only, like the poller.

Windows are config values in `~/.agor/config.yaml` (positive numbers; the keep window is never
shorter than the cleanup window):

```yaml
federation:
  remote_cleanup_after_hours: 24
  remote_keep_max_days: 7
  received_idle_cleanup_days: 3
```

## Invariants

- **Admin-only.** Every federation route requires `admin`; MCP tools go through those routes.
  The peer key's owner must be an admin on the peer (it creates branches there).
- **The key only goes to configured addresses** of its own peer, and only after that address passed
  the health check. Calls started after an address is removed
  from the peer never use it.
- **The key is write-only.** Sealed with `encryptApiKey` (AGOR_MASTER_SECRET); responses carry
  only `api_key_hint` (last four characters). Remote error text is bounded and has `agor_sk_…`
  and URL userinfo redacted before it is stored or returned.
- **Single-tenant only for outbound calls.** Peer create/patch, Test, and dispatch refuse with
  `Forbidden` unless `multi_tenancy.mode` is `static`, and the poller starts only in static mode:
  a tenant admin on a shared daemon must not be able to make it call into the host's network.
  Listing and removing existing rows stay available.
- **Bounded peer calls.** Every request has a timeout (2.5s or 10s address probe, 10s poll, 60s session create, 180s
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
