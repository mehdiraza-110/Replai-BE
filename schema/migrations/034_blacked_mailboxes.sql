-- "Blacked" mailboxes: inboxes beyond the per-domain cap. They are marked deleted (so every normal query skips them) and flagged
-- is_blacked, and are reachable only through the key-protected backend API. Nothing in the app UI lists, counts or sends from them.
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS is_blacked BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE mailboxes ADD COLUMN IF NOT EXISTS blacked_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_mailboxes_blacked ON mailboxes(domain_id) WHERE is_blacked = TRUE;

-- Keys for the backend API. Only a SHA-256 hash is stored; the key itself is shown once when it is created.
CREATE TABLE IF NOT EXISTS blacked_api_keys (
  id SERIAL PRIMARY KEY,
  name VARCHAR(100) NOT NULL,
  key_hash CHAR(64) NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- Every message sent through the API, so volume per inbox can be limited and audited.
CREATE TABLE IF NOT EXISTS blacked_sends (
  id BIGSERIAL PRIMARY KEY,
  mailbox_id INT NOT NULL REFERENCES mailboxes(id),
  key_id INT REFERENCES blacked_api_keys(id),
  to_address VARCHAR(350) NOT NULL,
  subject TEXT,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blacked_sends_mailbox ON blacked_sends(mailbox_id, created_at);
