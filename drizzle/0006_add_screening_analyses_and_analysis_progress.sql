CREATE TABLE screening_analyses (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  market TEXT NOT NULL,
  name TEXT NOT NULL,
  analysis_date TEXT NOT NULL,
  detail TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE analysis_progress (
  id INTEGER PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
