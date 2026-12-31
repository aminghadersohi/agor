ALTER TABLE "federation_session_links" ADD COLUMN "terminal_at" integer;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_state" text;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_reason" text;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleanup_attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "federation_session_links" ADD COLUMN "cleaned_at" integer;
--> statement-breakpoint
UPDATE "federation_session_links"
  SET "terminal_at" = COALESCE("last_polled_at", "updated_at"),
      "cleanup_state" = 'pending',
      "next_poll_at" = COALESCE("last_polled_at", "updated_at")
  WHERE "status" IN ('completed', 'failed', 'stopped', 'timed_out');
