ALTER TABLE background_entries ADD COLUMN mechanism_sources TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE background_entries ADD COLUMN evidence_support TEXT NOT NULL DEFAULT '[]';
--> statement-breakpoint
CREATE TABLE report_sedimentation_log (
  id TEXT PRIMARY KEY,
  report_key TEXT NOT NULL,
  code TEXT NOT NULL,
  market TEXT NOT NULL,
  report_hash TEXT NOT NULL,
  industry_raw TEXT NOT NULL DEFAULT '',
  mapped_industry TEXT NOT NULL DEFAULT '',
  mapping_version TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'registered',
  candidate_count INTEGER NOT NULL DEFAULT 0,
  accepted_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX report_sedimentation_log_key_hash ON report_sedimentation_log (report_key, report_hash);
--> statement-breakpoint
CREATE TABLE industry_vocab_pending (
  id TEXT PRIMARY KEY,
  raw_industry TEXT NOT NULL,
  report_keys TEXT NOT NULL DEFAULT '[]',
  report_count INTEGER NOT NULL DEFAULT 0,
  candidate_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  mapped_industry TEXT NOT NULL DEFAULT '',
  first_seen_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX industry_vocab_pending_raw ON industry_vocab_pending (raw_industry);
--> statement-breakpoint
CREATE TABLE unified_review_decisions (
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL,
  source TEXT NOT NULL,
  decision TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  duration_ms INTEGER NOT NULL DEFAULT 0,
  red_line_flags TEXT NOT NULL DEFAULT '[]',
  reviewer TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
