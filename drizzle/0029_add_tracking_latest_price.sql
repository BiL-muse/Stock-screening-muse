ALTER TABLE tracked_stocks ADD COLUMN latest_price REAL;
--> statement-breakpoint
ALTER TABLE tracked_stocks ADD COLUMN latest_price_date TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE tracked_stocks ADD COLUMN latest_price_source TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE tracked_stocks ADD COLUMN latest_price_updated_at INTEGER;
