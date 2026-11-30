-- 030 — Ticket triage: priority, assignee and due date (overdue is derived). Additive and idempotent.
-- Status 'in_progress' needs no change: status is plain TEXT validated in app code.

ALTER TABLE feedback ADD COLUMN IF NOT EXISTS priority    TEXT NOT NULL DEFAULT 'medium';
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS assignee_id INT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE feedback ADD COLUMN IF NOT EXISTS due_at      TIMESTAMPTZ;

-- Existing tickets get the default 7-day (medium) SLA from when they were opened.
UPDATE feedback SET due_at = created_at + INTERVAL '7 days' WHERE due_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_feedback_assignee ON feedback (assignee_id) WHERE assignee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_feedback_due      ON feedback (due_at) WHERE due_at IS NOT NULL;
