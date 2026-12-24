ALTER TABLE research_sessions ADD COLUMN diagnosis_grading_status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN checkpoint_grading_status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN retest_reason TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN retest_grading_status TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_conclusions ADD COLUMN q1_comment TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_conclusions ADD COLUMN q2_comment TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_conclusions ADD COLUMN q3_comment TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_conclusions ADD COLUMN grading_status TEXT NOT NULL DEFAULT '';
