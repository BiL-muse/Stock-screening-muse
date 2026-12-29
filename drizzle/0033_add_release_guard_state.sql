-- Download-burst guard: persisted failure backoff for release/pack downloads.
ALTER TABLE list_release_state ADD COLUMN release_guard_state TEXT NOT NULL DEFAULT '';
