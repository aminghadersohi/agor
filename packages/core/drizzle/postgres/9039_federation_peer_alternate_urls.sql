-- Fork-only LAN federation: ordered fallback base URLs for a peer that changes
-- networks. Column only, on the tenant-owned federation_peers table: the 9037
-- tenant isolation policy and table grants already cover it, and peers stay
-- invisible to system link discovery. Existing peers get an empty list.
SET LOCAL lock_timeout = '3s';
--> statement-breakpoint
ALTER TABLE "federation_peers" ADD COLUMN "alternate_base_urls" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
SET LOCAL lock_timeout = DEFAULT;
