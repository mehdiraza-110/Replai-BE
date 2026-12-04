-- 031 — Welcome tutorial: when a person finished or left it. NULL = they have not seen it, so it opens by itself
-- once at their next sign-in. Additive and idempotent.
ALTER TABLE users ADD COLUMN IF NOT EXISTS tutorial_seen_at TIMESTAMPTZ;
