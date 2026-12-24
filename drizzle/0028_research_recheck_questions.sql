CREATE TABLE research_recheck_questions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  market TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'event',
  event_level INTEGER NOT NULL DEFAULT 0,
  event_title TEXT NOT NULL DEFAULT '',
  event_summary TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  event_date TEXT NOT NULL DEFAULT '',
  dedupe_key TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'generating',
  answer TEXT NOT NULL DEFAULT '',
  score INTEGER,
  comment TEXT NOT NULL DEFAULT '',
  impact_note TEXT NOT NULL DEFAULT '',
  delivered_at INTEGER,
  expires_at INTEGER,
  answered_at INTEGER,
  graded_at INTEGER,
  notified_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX research_recheck_session_idx ON research_recheck_questions (session_id, status);
--> statement-breakpoint
CREATE INDEX research_recheck_dedupe_idx ON research_recheck_questions (dedupe_key);
