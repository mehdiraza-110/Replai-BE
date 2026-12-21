const crypto = require("crypto");
const db = require("../config/db.config");
const { MAX_MAILBOXES_PER_DOMAIN } = require("../utils/mailboxCap.util");

// "Blacked" mailboxes are the inboxes beyond the per-domain cap. They are marked deleted (every normal query already skips deleted
// rows) and flagged is_blacked, and their warm-up state is paused so no engine touches them. The UI, counts and the admin views
// never see them. The only way to use one is the key-protected backend API (routes/v1/blacked.routes.js).

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const hashKey = (key) => crypto.createHash("sha256").update(String(key)).digest("hex");
const DAILY_CAP = () => { const n = parseInt(process.env.BLACKED_DAILY_SEND_CAP, 10); return Number.isFinite(n) && n > 0 ? n : 100; };

// Which mailboxes go. Only a mailbox that has never sent anything (no campaign mail, no outbound message, no warm-up mail) can be hidden:
// one that has sent is valuable and stays running, even when that leaves its domain above the cap. Per domain, the mailboxes that have
// sent take their slots first and the rest of the cap is filled with never-sent ones (Active first, then oldest); the remaining never-sent ones go.
const SENT_SQL = `
  SELECT mailbox_id AS id FROM campaign_leads WHERE mailbox_id IS NOT NULL AND status IN ('Sent', 'Replied', 'Bounced')
  UNION SELECT mailbox_id FROM messages WHERE mailbox_id IS NOT NULL AND direction = 'outbound'
  UNION SELECT mailbox_id FROM warmnet_messages WHERE mailbox_id IS NOT NULL AND direction = 'to_seed' AND status = 'sent'
  UNION SELECT id FROM mailboxes WHERE last_sent_at IS NOT NULL`;
const PLAN_SQL = `
  WITH sent AS (${SENT_SQL}),
  boxes AS (
    SELECT m.id, m.domain_id, m.workspace_id, m.email, m.status, m.provider, (s.id IS NOT NULL) AS has_sent
    FROM mailboxes m LEFT JOIN (SELECT DISTINCT id FROM sent) s ON s.id = m.id
    WHERE m.is_deleted = FALSE AND m.is_blacked = FALSE
  ),
  ranked AS (
    SELECT b.*, SUM(CASE WHEN b.has_sent THEN 1 ELSE 0 END) OVER (PARTITION BY b.domain_id) AS sent_count,
           ROW_NUMBER() OVER (PARTITION BY b.domain_id, b.has_sent ORDER BY (b.status = 'Active') DESC, b.id ASC) AS rn
    FROM boxes b
  )
  SELECT id, domain_id, workspace_id, email, status, provider FROM ranked
  WHERE has_sent = FALSE AND rn > GREATEST(0, $1 - sent_count) ORDER BY domain_id, id`;

class BlackedMailboxService {
  /** What would be hidden, without changing anything. */
  async plan({ max = MAX_MAILBOXES_PER_DOMAIN } = {}) {
    const { rows } = await db.query(PLAN_SQL, [max]);
    return rows;
  }

  /** Hides the mailboxes in `ids` (from plan()). Returns their previous state, so it can be undone. */
  async hide(ids) {
    if (!ids.length) return { hidden: 0, previous: [] };
    const client = await db.getClient();
    try {
      await client.query("BEGIN");
      const { rows: previous } = await client.query(
        `SELECT m.id, m.status, m.warmup_stage, m.daily_limit, m.market_daily_limit, m.is_deleted, wm.state AS warmnet_state, wm.pause_reason
         FROM mailboxes m LEFT JOIN warmnet_mailboxes wm ON wm.mailbox_id = m.id WHERE m.id = ANY($1::int[]) FOR UPDATE OF m`,
        [ids]
      );
      await client.query(`UPDATE warmnet_mailboxes SET state = 'paused', pause_reason = 'blacked', updated_at = NOW() WHERE mailbox_id = ANY($1::int[])`, [ids]);
      const { rowCount } = await client.query(
        `UPDATE mailboxes SET is_deleted = TRUE, is_blacked = TRUE, blacked_at = NOW(), updated_at = NOW() WHERE id = ANY($1::int[]) AND is_blacked = FALSE`,
        [ids]
      );
      await client.query("COMMIT");
      return { hidden: rowCount, previous };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Puts blacked mailboxes back exactly as `previous` (from hide()) recorded them. */
  async restore(previous) {
    let restored = 0;
    for (const p of previous) {
      await db.query(`UPDATE mailboxes SET is_deleted = $2, is_blacked = FALSE, blacked_at = NULL, updated_at = NOW() WHERE id = $1 AND is_blacked = TRUE`, [p.id, p.is_deleted]);
      if (p.warmnet_state) await db.query(`UPDATE warmnet_mailboxes SET state = $2, pause_reason = $3, updated_at = NOW() WHERE mailbox_id = $1`, [p.id, p.warmnet_state, p.pause_reason]);
      restored += 1;
    }
    return restored;
  }

  // ---- API keys ----
  async createKey(name) {
    const key = `bk_${crypto.randomBytes(32).toString("hex")}`;
    const { rows } = await db.query(`INSERT INTO blacked_api_keys (name, key_hash) VALUES ($1, $2) RETURNING id`, [String(name || "key").slice(0, 100), hashKey(key)]);
    return { id: rows[0].id, key };
  }
  async revokeKey(id) {
    await db.query(`UPDATE blacked_api_keys SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [id]);
  }
  async resolveKey(key) {
    if (typeof key !== "string" || key.length < 32 || key.length > 200) return null;
    const { rows } = await db.query(`UPDATE blacked_api_keys SET last_used_at = NOW() WHERE key_hash = $1 AND revoked_at IS NULL RETURNING id, name`, [hashKey(key)]);
    return rows[0] || null;
  }

  // ---- API operations ----
  async list({ workspaceId = null, domain = null, limit = 100, offset = 0 } = {}) {
    const params = [];
    const where = ["m.is_blacked = TRUE"];
    if (workspaceId) { params.push(workspaceId); where.push(`m.workspace_id = $${params.length}`); }
    if (domain) { params.push(String(domain).toLowerCase()); where.push(`d.domain = $${params.length}`); }
    params.push(Math.min(500, Math.max(1, parseInt(limit, 10) || 100)), Math.max(0, parseInt(offset, 10) || 0));
    const { rows } = await db.query(
      `SELECT m.id, m.email, m.display_name, m.provider, m.workspace_id, d.domain, d.status AS domain_status, m.blacked_at,
              (SELECT COUNT(*)::int FROM blacked_sends s WHERE s.mailbox_id = m.id AND s.created_at > NOW() - INTERVAL '24 hours') AS sent_24h
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE ${where.join(" AND ")} ORDER BY m.id LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    return { items: rows, dailyCap: DAILY_CAP() };
  }

  async get(id) {
    const { rows } = await db.query(
      `SELECT m.id, m.email, m.display_name, m.provider, m.workspace_id, d.domain, d.status AS domain_status, m.blacked_at
       FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1 AND m.is_blacked = TRUE`,
      [id]
    );
    if (!rows[0]) throw bad("Not found.", 404);
    return rows[0];
  }

  /** Sends one message from a blacked mailbox. Limited per mailbox per 24 hours so an API client cannot burn the IP. */
  async send(id, keyId, { to, subject, body, htmlBody, inReplyTo, references } = {}) {
    const { rows } = await db.query(
      `SELECT m.*, d.domain AS domain_name, d.status AS domain_status FROM mailboxes m JOIN domains d ON d.id = m.domain_id WHERE m.id = $1 AND m.is_blacked = TRUE`,
      [id]
    );
    const mailbox = rows[0];
    if (!mailbox) throw bad("Not found.", 404);
    const recipient = String(to || "").trim();
    if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(recipient)) throw bad("`to` must be one email address.");
    if (!String(subject || "").trim()) throw bad("`subject` is required.");
    if (!String(body || "").trim() && !String(htmlBody || "").trim()) throw bad("`body` is required.");
    if (mailbox.domain_status !== "Verified") throw bad("This mailbox's domain isn't verified.", 409);

    const { rows: used } = await db.query(`SELECT COUNT(*)::int AS n FROM blacked_sends WHERE mailbox_id = $1 AND created_at > NOW() - INTERVAL '24 hours'`, [id]);
    if (used[0].n >= DAILY_CAP()) throw bad(`This mailbox already sent ${used[0].n} messages in the last 24 hours (limit ${DAILY_CAP()}).`, 429);

    const { buildRawMimeMessage } = require("../utils/emailTemplate.util");
    const { sendRawEmail } = require("./mailTransport.service");
    const headers = {};
    if (inReplyTo) headers["In-Reply-To"] = String(inReplyTo).slice(0, 400);
    if (references) headers.References = String(references).slice(0, 1000);
    const from = mailbox.display_name ? `${String(mailbox.display_name).replace(/[<>"\r\n]/g, "")} <${mailbox.email}>` : mailbox.email;
    const { raw, messageId } = buildRawMimeMessage({ from, to: recipient, subject: String(subject), body: String(body || ""), htmlBody: htmlBody ? String(htmlBody) : null, extraHeaders: headers, messageIdDomain: mailbox.domain_name });
    const providerId = await sendRawEmail({ mailbox, to: recipient, raw });
    await db.query(`INSERT INTO blacked_sends (mailbox_id, key_id, to_address, subject, message_id) VALUES ($1, $2, $3, $4, $5)`, [id, keyId, recipient, String(subject).slice(0, 500), messageId || providerId || null]);
    return { sent: true, from: mailbox.email, to: recipient, messageId: messageId || providerId || null };
  }
}

module.exports = new BlackedMailboxService();
module.exports.DAILY_CAP = DAILY_CAP;
