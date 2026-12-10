-- 032 — Push positive leads into GoHighLevel sub-accounts (locations) chosen by the workspace.
-- An agency-level private integration key can list its sub-accounts; the workspace picks the ones that receive leads.
-- location_id stays as the "primary" location (used by the reply-sync) and is now optional for agency connections.
ALTER TABLE ghl_integrations ALTER COLUMN location_id DROP NOT NULL;
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS auth_type VARCHAR(20) NOT NULL DEFAULT 'private_key';
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS company_id VARCHAR(120);
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS use_server_key BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS target_locations JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS push_positive_leads BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE ghl_integrations ALTER COLUMN api_key_encrypted DROP NOT NULL;
ALTER TABLE ghl_integrations ALTER COLUMN api_key_iv DROP NOT NULL;
ALTER TABLE ghl_integrations ALTER COLUMN api_key_tag DROP NOT NULL;
