-- 039_calling.sql: a campaign can email, call, or both. Calls are placed by CloseVybe (services/calling).
-- Apply by hand: psql -1 -f schema/migrations/039_calling.sql (additive and safe to run twice).

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS email_enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_agent_id INT;          -- CloseVybe agent
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_schedule JSONB;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_campaign_id INT;       -- CloseVybe campaign
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_status VARCHAR(12)
  CHECK (call_status IN ('pending', 'scheduled', 'live', 'paused', 'stopped', 'completed', 'error'));
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_error TEXT;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS call_synced_at TIMESTAMP;

-- One CloseVybe account per workspace.
CREATE TABLE IF NOT EXISTS workspace_calling (
  workspace_id INT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id INT NOT NULL,
  token_encrypted TEXT NOT NULL,
  webhook_key VARCHAR(64) NOT NULL UNIQUE,
  webhook_secret_encrypted TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Call state per campaign lead, kept apart from campaign_leads.status, which drives email follow-ups.
CREATE TABLE IF NOT EXISTS campaign_calls (
  campaign_lead_id INT PRIMARY KEY REFERENCES campaign_leads(id) ON DELETE CASCADE,
  campaign_id INT NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  phone VARCHAR(20),
  remote_lead_id INT,
  status VARCHAR(12) NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'queued', 'calling', 'answered', 'no_answer', 'skipped')),
  skipped_reason VARCHAR(160),
  attempts INT NOT NULL DEFAULT 0,
  conversation_id INT,
  outcome VARCHAR(200),
  duration_seconds INT,
  summary TEXT,
  has_recording BOOLEAN NOT NULL DEFAULT FALSE,
  called_at TIMESTAMPTZ,
  next_attempt_at TIMESTAMPTZ,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_campaign_calls_campaign ON campaign_calls(campaign_id, status);
CREATE INDEX IF NOT EXISTS idx_campaign_calls_remote ON campaign_calls(campaign_id, remote_lead_id);
