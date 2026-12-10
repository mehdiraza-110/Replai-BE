-- 033 — Campaign wizard autosave: one in-progress draft per person per workspace, restored where they left off.
-- Additive and idempotent. `data` is the wizard state (name, leads, sequence, mailboxes, schedule) as the browser sends it.
CREATE TABLE IF NOT EXISTS campaign_drafts (
  id SERIAL PRIMARY KEY,
  workspace_id INT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  step SMALLINT NOT NULL DEFAULT 1,
  data JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, user_id)
);
