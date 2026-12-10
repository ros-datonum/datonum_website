-- ids are random 16-byte base32 text; times are epoch milliseconds.
CREATE TABLE users (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  company TEXT,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER,
  product_updates INTEGER NOT NULL DEFAULT 0,
  measurement_emails INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  device TEXT,
  place TEXT
);
CREATE INDEX sessions_user_idx ON sessions(user_id);

CREATE TABLE identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  email TEXT,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX identities_user_idx ON identities(user_id);

CREATE TABLE email_codes (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL,
  purpose TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX email_codes_email_idx ON email_codes(email, created_at);

CREATE TABLE rate_events (
  key TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX rate_events_key_idx ON rate_events(key, at);

CREATE TABLE workflows (
  id TEXT PRIMARY KEY NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  name TEXT NOT NULL,
  source TEXT,
  file_name TEXT,
  nodes INTEGER,
  ai_nodes INTEGER,
  size TEXT,
  hotspots INTEGER,
  result_json TEXT,
  runs_per_month INTEGER,
  agent_model TEXT,
  r2_key TEXT,
  scanned_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (user_id, key)
);

CREATE TABLE anon_scans (
  id TEXT PRIMARY KEY NOT NULL,
  at INTEGER NOT NULL,
  workflows INTEGER,
  hotspots INTEGER,
  sizes TEXT,
  ai_nodes INTEGER
);
