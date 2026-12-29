-- 040_linkedin.sql: LinkedIn as a third campaign channel (services/linkedin, through Unipile).
-- Apply by hand after 039: psql -1 -f schema/migrations/040_linkedin.sql (additive and safe to run twice).

-- Each person connects their own LinkedIn account inside a workspace.
CREATE TABLE IF NOT EXISTS linkedin_accounts (
  id SERIAL PRIMARY KEY,
  workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider_account_id VARCHAR(80) UNIQUE,
  name VARCHAR(220),
  status VARCHAR(16) NOT NULL DEFAULT 'connected' CHECK (status IN ('connected', 'disconnected')),
  -- Earliest moment of the next invitation or message, so actions are irregularly spaced.
  next_action_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, user_id)
);

-- One-time value tying a hosted sign-in back to the person who started it.
CREATE TABLE IF NOT EXISTS linkedin_connect_states (
  state VARCHAR(64) PRIMARY KEY,
  workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every call made on a LinkedIn account, for the daily and weekly limits.
CREATE TABLE IF NOT EXISTS linkedin_actions (
  id BIGSERIAL PRIMARY KEY,
  account_id INT NOT NULL REFERENCES linkedin_accounts(id) ON DELETE CASCADE,
  kind VARCHAR(10) NOT NULL CHECK (kind IN ('invite', 'message', 'profile', 'search')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_linkedin_actions_account ON linkedin_actions(account_id, kind, created_at);

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_account_id INT REFERENCES linkedin_accounts(id) ON DELETE SET NULL;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_settings JSONB;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_status VARCHAR(12)
  CHECK (linkedin_status IN ('pending', 'live', 'paused', 'stopped', 'completed'));
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_error TEXT;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_search_cursor TEXT;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS linkedin_search_done BOOLEAN NOT NULL DEFAULT FALSE;

-- People a campaign reaches on LinkedIn: imported leads with a profile link, and people found by search (who have no email).
CREATE TABLE IF NOT EXISTS campaign_linkedin_leads (
  id SERIAL PRIMARY KEY,
  campaign_id INT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_lead_id INT REFERENCES campaign_leads(id) ON DELETE SET NULL,
  source VARCHAR(8) NOT NULL CHECK (source IN ('import', 'search')),
  provider_user_id VARCHAR(120),
  public_identifier VARCHAR(200),
  full_name VARCHAR(220),
  headline VARCHAR(500),
  company VARCHAR(220),
  location VARCHAR(220),
  status VARCHAR(12) NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'invited', 'connected', 'replied', 'completed', 'skipped', 'failed')),
  skipped_reason VARCHAR(160),
  invited_at TIMESTAMPTZ,
  connected_at TIMESTAMPTZ,
  -- Follow-up messages sent so far, and when the next one is due.
  message_step INT NOT NULL DEFAULT 0,
  next_message_at TIMESTAMPTZ,
  chat_id VARCHAR(120),
  last_reply TEXT,
  replied_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_cll_provider ON campaign_linkedin_leads(campaign_id, provider_user_id) WHERE provider_user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cll_public ON campaign_linkedin_leads(campaign_id, lower(public_identifier)) WHERE public_identifier IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cll_lead ON campaign_linkedin_leads(campaign_id, campaign_lead_id) WHERE campaign_lead_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cll_campaign ON campaign_linkedin_leads(campaign_id, status);
