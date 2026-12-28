-- 035 — Per-sub-account GoHighLevel tokens.
-- An agency-level private integration can list sub-accounts but cannot read their pipelines or opportunities, so each
-- selected sub-account may carry its own token: { "<locationId>": "<iv>.<tag>.<ciphertext>" } (AES-256-GCM, never returned by the API).
-- Additive and idempotent.
ALTER TABLE ghl_integrations ADD COLUMN IF NOT EXISTS location_tokens JSONB NOT NULL DEFAULT '{}'::jsonb;
