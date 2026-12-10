// Autosaved campaign-wizard draft: one per (workspace, user). The browser owns the shape of `data`; we only bound it.
// Saves MERGE top-level keys, so the browser can send just what changed (a big uploaded lead list is sent once).
const db = require("../config/db.config");

const MAX_BYTES = 40 * 1024 * 1024;

const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });

async function get(workspaceId, userId) {
  const { rows } = await db.query(
    `SELECT step, data, updated_at FROM campaign_drafts WHERE workspace_id = $1 AND user_id = $2`,
    [workspaceId, userId],
  );
  return rows[0] ? { step: rows[0].step, data: rows[0].data, updatedAt: rows[0].updated_at } : null;
}

async function save(workspaceId, userId, { step, data } = {}) {
  if (!userId) throw bad("Sign in to save a draft");
  if (!data || typeof data !== "object" || Array.isArray(data)) throw bad("Draft data is required");
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json) > MAX_BYTES) throw bad("This draft is too large to save");
  const s = Math.min(Math.max(Number(step) || 1, 1), 4);
  const { rows } = await db.query(
    `INSERT INTO campaign_drafts (workspace_id, user_id, step, data) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET step = EXCLUDED.step, data = campaign_drafts.data || EXCLUDED.data, updated_at = NOW()
     RETURNING updated_at`,
    [workspaceId, userId, s, json],
  );
  return { updatedAt: rows[0].updated_at };
}

async function remove(workspaceId, userId) {
  await db.query(`DELETE FROM campaign_drafts WHERE workspace_id = $1 AND user_id = $2`, [workspaceId, userId]);
  return { deleted: true };
}

module.exports = { get, save, remove };
