CREATE TABLE "federation_peers" (
  "peer_id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "base_url" text NOT NULL,
  "ui_url" text,
  "remote_board_id" text,
  "api_key_encrypted" text NOT NULL,
  "api_key_hint" text,
  "enabled" integer DEFAULT 1 NOT NULL,
  "created_by" text NOT NULL,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  "last_seen_at" integer,
  "last_status" text
);
--> statement-breakpoint
CREATE UNIQUE INDEX "federation_peers_name_idx" ON "federation_peers" ("name");
--> statement-breakpoint
CREATE TABLE "federation_session_links" (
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
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  "last_polled_at" integer,
  "next_poll_at" integer
);
--> statement-breakpoint
CREATE INDEX "federation_session_links_poll_idx" ON "federation_session_links" ("next_poll_at", "link_id");
--> statement-breakpoint
CREATE INDEX "federation_session_links_board_idx" ON "federation_session_links" ("local_board_id");
--> statement-breakpoint
CREATE INDEX "federation_session_links_peer_idx" ON "federation_session_links" ("peer_id");
