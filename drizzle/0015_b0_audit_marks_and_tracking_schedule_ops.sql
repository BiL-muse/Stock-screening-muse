ALTER TABLE research_log ADD COLUMN audit_mark TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_log ADD COLUMN audit_marked_at INTEGER;
--> statement-breakpoint
CREATE TABLE tracking_schedule_ops (
  id TEXT PRIMARY KEY,
  stock_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  market TEXT NOT NULL,
  operation TEXT NOT NULL,
  status TEXT NOT NULL,
  cron_id TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
