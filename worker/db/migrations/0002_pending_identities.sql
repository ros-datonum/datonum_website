-- A provider identity whose email the provider did not vouch for. It links only after the same
-- browser (token_hash) confirms that email with a code. Times are epoch milliseconds.
CREATE TABLE pending_identities (
  provider TEXT NOT NULL,
  subject TEXT NOT NULL,
  email TEXT NOT NULL,
  token_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject, email)
);
CREATE INDEX pending_identities_token_idx ON pending_identities(token_hash);
