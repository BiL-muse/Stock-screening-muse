ALTER TABLE tracking_schedule_ops ADD COLUMN desired TEXT NOT NULL DEFAULT 'present';
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN cron_ids TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN goal_id TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN goal_slug TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN claimed_at INTEGER;
--> statement-breakpoint
ALTER TABLE tracking_schedule_ops ADD COLUMN verified_at INTEGER;
--> statement-breakpoint
UPDATE tracking_schedule_ops SET desired = 'absent' WHERE operation = 'remove';
