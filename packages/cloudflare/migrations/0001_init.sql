-- Every message received. Payloads are cleared after the retention period; the rows stay.
CREATE TABLE messages (
  id              TEXT PRIMARY KEY,
  source          TEXT NOT NULL,
  type            TEXT NOT NULL,
  key             TEXT NOT NULL,
  courier_key     TEXT NOT NULL,
  version         TEXT NOT NULL,
  payload         TEXT,
  status          TEXT NOT NULL,
  received_at     INTEGER NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER
);
CREATE INDEX messages_by_record ON messages (courier_key, status);
CREATE INDEX messages_by_status ON messages (status, received_at);
CREATE INDEX messages_by_source ON messages (source, received_at);

-- One row per delivery attempt.
CREATE TABLE attempts (
  message_id  TEXT NOT NULL,
  number      INTEGER NOT NULL,
  at          INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  outcome     TEXT NOT NULL,
  status      INTEGER,
  reason      TEXT NOT NULL
);
CREATE INDEX attempts_by_message ON attempts (message_id);
CREATE INDEX attempts_by_time ON attempts (at);

CREATE TABLE dead_letters (
  message_id  TEXT PRIMARY KEY,
  route       TEXT NOT NULL,
  courier_key TEXT NOT NULL,
  reason      TEXT NOT NULL,
  at          INTEGER NOT NULL,
  resolved    TEXT          -- JSON: {action, by, at, note}, or NULL while waiting
);
CREATE INDEX dead_letters_open ON dead_letters (resolved, at);

-- Per record: last version delivered, the receipt for the echo check, and a hold.
CREATE TABLE record_state (
  courier_key  TEXT PRIMARY KEY,
  last_version TEXT,
  receipt      TEXT,
  hold         TEXT
);

-- Controls (pause, suppress) and other small values kept between runs.
CREATE TABLE settings (
  name  TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
