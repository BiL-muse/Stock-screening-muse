CREATE TABLE research_sessions (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  market TEXT NOT NULL,
  industry_primary TEXT NOT NULL DEFAULT '',
  industry_secondary TEXT NOT NULL DEFAULT '[]',
  pack_id TEXT,
  previous_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  entry_source TEXT NOT NULL DEFAULT 'research',
  diagnosis_score INTEGER,
  diagnosis_answers TEXT NOT NULL DEFAULT '[]',
  path_mode TEXT,
  current_stage INTEGER NOT NULL DEFAULT 1,
  decision TEXT,
  decision_reason TEXT NOT NULL DEFAULT '',
  reopen_conditions TEXT NOT NULL DEFAULT '[]',
  observe_verification TEXT NOT NULL DEFAULT '',
  observe_date TEXT,
  conclusion_valid_until TEXT,
  validity_tier TEXT NOT NULL DEFAULT 'medium',
  completeness_score INTEGER NOT NULL DEFAULT 0,
  completeness_breakdown TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  decided_at INTEGER
);
--> statement-breakpoint
CREATE TABLE research_stages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  stage INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'not_started',
  checkpoint_q TEXT NOT NULL DEFAULT '',
  checkpoint_answer TEXT NOT NULL DEFAULT '',
  checkpoint_score INTEGER,
  checkpoint_reason TEXT NOT NULL DEFAULT '',
  reteach_note TEXT NOT NULL DEFAULT '',
  retest_q TEXT NOT NULL DEFAULT '',
  retest_answer TEXT NOT NULL DEFAULT '',
  retest_score INTEGER,
  completed_at INTEGER,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  turn_no INTEGER NOT NULL,
  stage INTEGER,
  kind TEXT NOT NULL,
  user_text TEXT NOT NULL DEFAULT '',
  assistant_summary TEXT NOT NULL DEFAULT '',
  sources TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_ledger (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  stage INTEGER,
  status TEXT NOT NULL DEFAULT 'open',
  source_entry_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
--> statement-breakpoint
CREATE TABLE research_conclusions (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  q1_text TEXT NOT NULL DEFAULT '',
  q1_score INTEGER,
  q2_text TEXT NOT NULL DEFAULT '',
  q2_score INTEGER,
  q3_text TEXT NOT NULL DEFAULT '',
  q3_score INTEGER,
  strongest_counter TEXT NOT NULL DEFAULT '',
  next_verification TEXT NOT NULL DEFAULT '',
  basis_entry_ids TEXT NOT NULL DEFAULT '[]',
  delayed_retest_due TEXT,
  delayed_retest_result TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE industry_packs (
  id TEXT PRIMARY KEY,
  sector TEXT NOT NULL DEFAULT '',
  industry TEXT NOT NULL,
  label_source TEXT NOT NULL DEFAULT 'system',
  stock_count_in_universe INTEGER,
  parent_pack_id TEXT,
  split_from TEXT,
  last_maintained_at INTEGER,
  archived_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE background_entries (
  id TEXT PRIMARY KEY,
  layer TEXT NOT NULL,
  pack_id TEXT,
  section TEXT NOT NULL,
  content TEXT NOT NULL,
  entry_class TEXT NOT NULL,
  source_urls TEXT NOT NULL DEFAULT '[]',
  source_level TEXT NOT NULL DEFAULT 'single_secondary',
  source_date TEXT,
  verified_date TEXT,
  expires_at TEXT,
  review_trigger TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'proposed',
  superseded_by TEXT,
  conflict_with TEXT NOT NULL DEFAULT '[]',
  origin_session_id TEXT,
  correction_note TEXT NOT NULL DEFAULT '',
  corrected_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE proposals (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  target_layer TEXT NOT NULL,
  impact TEXT NOT NULL DEFAULT 'normal',
  basis_summary TEXT NOT NULL DEFAULT '',
  evidence_support TEXT NOT NULL DEFAULT '',
  system_suggestion TEXT NOT NULL DEFAULT 'hold',
  suggestion_reason TEXT NOT NULL DEFAULT '',
  decision TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE research_log (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
