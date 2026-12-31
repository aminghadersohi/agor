-- Fork-only LAN federation: the origin archives a dispatched remote branch on
-- the peer once its link has been terminal for a while. Columns only, on the
-- tenant-owned federation_session_links table: the 9037 tenant isolation and
-- discovery policies and table grants already cover them. Existing terminal
-- links get a terminal time and become due once so the poller can decide.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "terminal_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_state" text;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_reason" text;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleaned_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "federation_session_links"
  SET "terminal_at" = COALESCE("last_polled_at", "updated_at"),
      "cleanup_state" = 'pending',
      "next_poll_at" = COALESCE("last_polled_at", "updated_at")
  WHERE "status" IN ('completed', 'failed', 'stopped', 'timed_out');
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
