-- 034 — Per-campaign GoHighLevel destination (sub-account + pipeline + stage).
-- A positive lead from a campaign that has a destination goes ONLY to that sub-account, as a contact plus an opportunity
-- in that pipeline/stage. Campaigns without one keep using the workspace's selected sub-accounts (see 032).
-- Additive and idempotent.
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_location_id VARCHAR(120);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_location_name VARCHAR(220);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_pipeline_id VARCHAR(120);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_pipeline_name VARCHAR(220);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_stage_id VARCHAR(120);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ghl_stage_name VARCHAR(220);
