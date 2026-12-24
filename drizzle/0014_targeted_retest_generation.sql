ALTER TABLE research_stages ADD COLUMN retest_q_source TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN retest_generation_status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN retest_generation_basis TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN retest_generation_at INTEGER;
