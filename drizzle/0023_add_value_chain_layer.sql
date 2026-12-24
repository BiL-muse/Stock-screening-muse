ALTER TABLE research_sessions ADD COLUMN value_chain_layer TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN value_chain_layer TEXT NOT NULL DEFAULT '';
