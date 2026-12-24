ALTER TABLE research_sessions ADD COLUMN diagnosis_confusions TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN generation_status TEXT NOT NULL DEFAULT 'none';
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN generation_at INTEGER;
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN generation_basis TEXT NOT NULL DEFAULT '{}';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN checkpoint_q_source TEXT NOT NULL DEFAULT 'template';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN scaffolds TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN confusion_target INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE research_stages ADD COLUMN reference_entries TEXT NOT NULL DEFAULT '[]';
