ALTER TABLE research_sessions ADD COLUMN decision_reason_primary TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN decision_confidence TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN verification_point_type TEXT NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE research_sessions ADD COLUMN decision_vocab_version INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE TABLE research_decision_summaries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  previous_id TEXT NOT NULL DEFAULT '',
  decision TEXT NOT NULL,
  reason_primary TEXT NOT NULL DEFAULT '',
  confidence TEXT NOT NULL DEFAULT '',
  verification_point_type TEXT NOT NULL DEFAULT '',
  verification_date TEXT NOT NULL DEFAULT '',
  verification_label TEXT NOT NULL DEFAULT '',
  completeness_score INTEGER NOT NULL DEFAULT 0,
  half_stages TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  vocab_version INTEGER NOT NULL DEFAULT 1,
  revisit_result TEXT NOT NULL DEFAULT '',
  revisit_decision_changed INTEGER,
  revisit_at INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE divergence_axes (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  market TEXT NOT NULL,
  stage INTEGER NOT NULL,
  issue TEXT NOT NULL,
  option_a TEXT NOT NULL,
  option_b TEXT NOT NULL,
  source_a TEXT NOT NULL DEFAULT '',
  source_date_a TEXT NOT NULL DEFAULT '',
  source_b TEXT NOT NULL DEFAULT '',
  source_date_b TEXT NOT NULL DEFAULT '',
  verification_event TEXT NOT NULL DEFAULT '',
  evidence_comparable INTEGER NOT NULL DEFAULT 0,
  stage_relevant INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'proposed',
  alias_of TEXT NOT NULL DEFAULT '',
  status_basis TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL DEFAULT '',
  decisive_event_at TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE divergence_answers (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  axis_id TEXT NOT NULL,
  stage INTEGER NOT NULL,
  choice TEXT NOT NULL,
  other_text TEXT NOT NULL DEFAULT '',
  answered_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX divergence_answers_session_axis ON divergence_answers (session_id, axis_id);
