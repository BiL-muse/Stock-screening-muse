ALTER TABLE background_entries ADD COLUMN applies_when text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN not_applies_when text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN applicability_basis text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN snapshot_entry_id text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN content_hash text DEFAULT '' NOT NULL;
--> statement-breakpoint
CREATE TABLE pack_outbox (
  id text PRIMARY KEY NOT NULL,
  entry_id text NOT NULL,
  content_hash text NOT NULL,
  payload text NOT NULL,
  origin_code text DEFAULT '' NOT NULL,
  origin_market text DEFAULT '' NOT NULL,
  status text DEFAULT 'queued' NOT NULL,
  attempts integer DEFAULT 0 NOT NULL,
  last_error text DEFAULT '' NOT NULL,
  next_retry_at integer,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX pack_outbox_content_hash_idx ON pack_outbox (content_hash);
--> statement-breakpoint
CREATE TABLE pack_snapshot_state (
  id integer PRIMARY KEY NOT NULL,
  sequence integer,
  vocab_version integer DEFAULT 0 NOT NULL,
  published_at text,
  applied_at integer,
  entry_count integer DEFAULT 0 NOT NULL,
  conflict_count integer DEFAULT 0 NOT NULL,
  shadow_count integer DEFAULT 0 NOT NULL,
  retired_count integer DEFAULT 0 NOT NULL,
  updated_at integer NOT NULL
);
