ALTER TABLE research_sessions ADD COLUMN subclass_tags text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN subclass_basis text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN subclass_classified_by text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN subclass_classified_at text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN subclass_tags text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN subclass_scope text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN subclass_tagged_by text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN subclass_tagged_at text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN tag_confidence text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN tag_provisional integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN origin text DEFAULT 'local' NOT NULL;
