CREATE TABLE list_release_state (
  id INTEGER PRIMARY KEY,
  applied_release_id TEXT,
  base_dates TEXT NOT NULL DEFAULT '{}',
  published_at TEXT,
  last_checked_at INTEGER,
  last_status TEXT NOT NULL DEFAULT '',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
