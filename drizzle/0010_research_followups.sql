CREATE TABLE research_followups (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  target_key TEXT NOT NULL,
  round INTEGER NOT NULL,
  question TEXT NOT NULL,
  confusion TEXT NOT NULL DEFAULT '',
  answer TEXT NOT NULL DEFAULT '',
  score_before INTEGER,
  score INTEGER,
  comment TEXT NOT NULL DEFAULT '',
  clarified INTEGER,
  reteach_note TEXT NOT NULL DEFAULT '',
  half_marked INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_answer',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
