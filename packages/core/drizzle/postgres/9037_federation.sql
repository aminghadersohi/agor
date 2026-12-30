-- Fork-only LAN federation: peer daemons this tenant may hand work to, and
-- local links to Sessions dispatched onto them. Soft identities only (no FKs
-- to branches/boards/sessions): a link must survive local branch deletion so
-- the remote Session stays discoverable, and the remote IDs live on another
-- database entirely. The discovery policy exposes only due routing identities
-- to the status poller, which re-enters tenant scope for every read and write.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
CREATE TABLE "federation_peers" (
  "tenant_id" text NOT NULL DEFAULT 'default',
  "peer_id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "base_url" text NOT NULL,
  "ui_url" text,
  "remote_board_id" text,
  "api_key_encrypted" text NOT NULL,
  "api_key_hint" text,
  "enabled" boolean DEFAULT true NOT NULL,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "last_seen_at" timestamp with time zone,
  "last_status" jsonb
);
--> statement-breakpoint
CREATE UNIQUE INDEX "federation_peers_tenant_name_idx" ON "federation_peers" ("tenant_id", "name");
--> statement-breakpoint
CREATE TABLE "federation_session_links" (
  "tenant_id" text NOT NULL DEFAULT 'default',
  "link_id" text PRIMARY KEY NOT NULL,
  "peer_id" text NOT NULL,
  "local_branch_id" text,
  "local_board_id" text,
  "remote_repo_id" text NOT NULL,
  "remote_branch_id" text NOT NULL,
  "remote_session_id" text NOT NULL,
  "remote_task_id" text,
  "remote_url" text NOT NULL,
  "title" text,
  "status" text DEFAULT 'dispatched' NOT NULL,
  "last_error" text,
  "created_by" text NOT NULL,
  "created_at" timestamp with time zone NOT NULL,
  "updated_at" timestamp with time zone NOT NULL,
  "last_polled_at" timestamp with time zone,
  "next_poll_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "federation_session_links_poll_idx" ON "federation_session_links" ("next_poll_at", "link_id");
--> statement-breakpoint
CREATE INDEX "federation_session_links_board_idx" ON "federation_session_links" ("tenant_id", "local_board_id");
--> statement-breakpoint
CREATE INDEX "federation_session_links_peer_idx" ON "federation_session_links" ("tenant_id", "peer_id");
--> statement-breakpoint
ALTER TABLE "federation_peers" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "federation_peers" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation_federation_peers" ON "federation_peers"
  USING (tenant_id = COALESCE(NULLIF(current_setting('agor.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = COALESCE(NULLIF(current_setting('agor.tenant_id', true), ''), 'default'));
--> statement-breakpoint
ALTER TABLE "federation_session_links" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE "federation_session_links" FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY "tenant_isolation_federation_session_links" ON "federation_session_links"
  USING (tenant_id = COALESCE(NULLIF(current_setting('agor.tenant_id', true), ''), 'default'))
  WITH CHECK (tenant_id = COALESCE(NULLIF(current_setting('agor.tenant_id', true), ''), 'default'));
--> statement-breakpoint
CREATE POLICY "federation_session_link_discovery" ON "federation_session_links" FOR SELECT
  USING (
    current_setting('agor.system_scope', true) = 'federation_link_discovery'
    AND "next_poll_at" IS NOT NULL
    AND "next_poll_at" <= CURRENT_TIMESTAMP
  );
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
