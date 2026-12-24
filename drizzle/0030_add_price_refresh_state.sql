ALTER TABLE list_release_state ADD COLUMN price_refresh_state TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE list_release_state ADD COLUMN price_refresh_targets TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE list_release_state ADD COLUMN price_refresh_last_attempt_at INTEGER;
--> statement-breakpoint
ALTER TABLE list_release_state ADD COLUMN price_refresh_last_status TEXT NOT NULL DEFAULT '';
