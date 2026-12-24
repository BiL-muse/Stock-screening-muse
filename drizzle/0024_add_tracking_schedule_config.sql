CREATE TABLE tracking_schedule_config (
  id INTEGER PRIMARY KEY,
  value TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN config_json TEXT NOT NULL DEFAULT '';
