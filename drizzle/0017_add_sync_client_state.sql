CREATE TABLE sync_client_state (
  id integer PRIMARY KEY,
  lock_raw text,
  state_raw text,
  updated_at integer NOT NULL
);
