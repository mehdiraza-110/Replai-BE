// LinkedIn accounts, lead search and campaign settings. Sending is in engine.js.
const crypto = require("crypto");
const db = require("../../config/db.config");
const client = require("./unipile.client");
const { refreshCampaignStatus } = require("../channelStatus");

const bad = (message, statusCode = 400, code = "LINKEDIN_INVALID") => Object.assign(new Error(message), { statusCode, code });
const enc = encodeURIComponent;
const NOTE_MAX = 300;
const MESSAGE_MAX = 2000;
const limit = (name, fallback) => {
  const n = Number.parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};
/** Per account. Deliberately well under what LinkedIn tolerates. */
const limits = () => ({ invitesPerDay: limit("LINKEDIN_DAILY_INVITES", 20), invitesPerWeek: limit("LINKEDIN_WEEKLY_INVITES", 80) });

// ---- the person's account ----

async function findAccount(workspaceId, userId) {
  const { rows } = await db.query(`SELECT * FROM linkedin_accounts WHERE workspace_id = $1 AND user_id = $2`, [workspaceId, userId]);
  return rows[0] || null;
}

async function requireAccount(workspaceId, userId) {
  const account = await findAccount(workspaceId, userId);
  if (!account?.provider_account_id || account.status !== "connected") throw bad("Connect your LinkedIn account first, under Settings, LinkedIn.", 400, "LINKEDIN_NOT_CONNECTED");
  return account;
}

async function status(workspaceId, userId) {
  if (!client.isConfigured()) return { enabled: false, connected: false, account: null, limits: limits() };
  const account = await findAccount(workspaceId, userId);
  return {
    enabled: true,
    connected: account?.status === "connected" && Boolean(account.provider_account_id),
    account: account?.provider_account_id ? { name: account.name, status: account.status } : null,
    limits: limits(),
  };
}

/** Returns the hosted sign-in page where the person logs in to LinkedIn. SendVybe never sees the password. */
async function connect(workspaceId, userId) {
  const account = await findAccount(workspaceId, userId);
  const state = crypto.randomBytes(24).toString("hex");
  await db.query(`DELETE FROM linkedin_connect_states WHERE created_at < now() - INTERVAL '1 day' OR (workspace_id = $1 AND user_id = $2)`, [workspaceId, userId]);
  await db.query(`INSERT INTO linkedin_connect_states (state, workspace_id, user_id) VALUES ($1, $2, $3)`, [state, workspaceId, userId]);
  // The app lives under /app, and APP_FRONTEND_URL may or may not already end with it.
  const frontend = String(process.env.APP_FRONTEND_URL || "http://localhost:5173").replace(/\/+$/, "").replace(/\/app$/, "");
  const data = await client.request("POST", "/auth/link", {
    body: {
      expires_on: new Date(Date.now() + 30 * 60_000).toISOString(),
      redirect_uri: `${frontend}/app/settings/linkedin`,
      state,
      // Signing in again must be the same LinkedIn member.
      ...(account?.provider_account_id ? { account_id: account.provider_account_id } : { providers: "linkedin" }),
    },
  });
  return { url: data.link };
}

async function bindAccount(state, accountId) {
  const { rows } = await db.query(`SELECT * FROM linkedin_connect_states WHERE state = $1 AND created_at > now() - INTERVAL '1 hour'`, [String(state || "")]);
  const pending = rows[0];
  if (!pending || !/^[A-Za-z0-9_-]{3,80}$/.test(String(accountId || ""))) throw bad("That sign-in link has expired. Start again.");
  const info = await client.request("GET", `/accounts/${enc(accountId)}`);
  if (String(info.provider).toLowerCase() !== "linkedin") throw bad("That account is not a LinkedIn account.");
  const existing = await findAccount(pending.workspace_id, pending.user_id);
  // The account id arrives through the browser. A new one must have been created by this sign-in, not picked up from elsewhere.
  if (existing?.provider_account_id !== accountId && new Date(info.created_at).getTime() < new Date(pending.created_at).getTime() - 5 * 60_000) {
    throw bad("That sign-in does not match. Start again.");
  }
  try {
    await db.query(
      `INSERT INTO linkedin_accounts (workspace_id, user_id, provider_account_id, name, status)
       VALUES ($1, $2, $3, $4, 'connected')
       ON CONFLICT (workspace_id, user_id) DO UPDATE SET provider_account_id = $3, name = $4, status = 'connected', next_action_at = NULL`,
      [pending.workspace_id, pending.user_id, accountId, String(info.name || "LinkedIn").slice(0, 220)]
    );
  } catch (error) {
    if (error.code === "23505") throw bad("That LinkedIn account is already connected by someone else.", 409);
    throw error;
  }
  await db.query(`DELETE FROM linkedin_connect_states WHERE state = $1`, [pending.state]);
  return { workspaceId: pending.workspace_id, userId: pending.user_id };
}

/** The browser coming back from the hosted sign-in. The state must belong to whoever is asking. */
async function completeConnect(workspaceId, userId, { state, accountId } = {}) {
  const { rows } = await db.query(`SELECT 1 FROM linkedin_connect_states WHERE state = $1 AND workspace_id = $2 AND user_id = $3`, [String(state || ""), workspaceId, userId]);
  // Already bound by the webhook: nothing left to do.
  if (!rows[0]) {
    const account = await findAccount(workspaceId, userId);
    if (account?.provider_account_id === accountId) return status(workspaceId, userId);
    throw bad("That sign-in link has expired. Start again.");
  }
  await bindAccount(state, accountId);
  return status(workspaceId, userId);
}

async function disconnect(workspaceId, userId) {
  const account = await findAccount(workspaceId, userId);
  if (!account) return status(workspaceId, userId);
  if (account.provider_account_id) {
    try {
      await client.request("DELETE", `/accounts/${enc(account.provider_account_id)}`);
    } catch (error) {
      // Already gone upstream is fine; anything else would leave a billed, signed-in account behind.
      if (error.upstream?.status !== 404) throw error;
    }
  }
  await db.query(`UPDATE linkedin_accounts SET provider_account_id = NULL, status = 'disconnected' WHERE id = $1`, [account.id]);
  const { rows } = await db.query(`UPDATE campaigns SET linkedin_status = 'paused' WHERE linkedin_account_id = $1 AND linkedin_status = 'live' RETURNING id`, [account.id]);
  for (const c of rows) await refreshCampaignStatus(c.id);
  return status(workspaceId, userId);
}

const setAccountStatus = (providerAccountId, value) =>
  db.query(`UPDATE linkedin_accounts SET status = $2 WHERE provider_account_id = $1`, [providerAccountId, value]);

// ---- search ----

const recordAction = (accountId, kind, at = new Date()) => db.query(`INSERT INTO linkedin_actions (account_id, kind, created_at) VALUES ($1, $2, $3)`, [accountId, kind, at]);

const ids = (list) => (Array.isArray(list) ? list : []).map((x) => ({ id: String(x?.id || "").slice(0, 40), name: String(x?.name || "").slice(0, 120) })).filter((x) => x.id).slice(0, 10);

/** The wizard's search form, or null when it is empty. */
function parseSearch(input) {
  if (!input || typeof input !== "object") return null;
  const search = {
    keywords: String(input.keywords || "").trim().slice(0, 200),
    title: String(input.title || "").trim().slice(0, 120),
    locations: ids(input.locations),
    industries: ids(input.industries),
    maxLeads: Math.min(Math.max(Number.parseInt(input.maxLeads, 10) || 100, 1), 1000),
  };
  return search.keywords || search.title || search.locations.length || search.industries.length ? search : null;
}

const searchBody = (search) => ({
  ...(search.keywords ? { keywords: search.keywords } : {}),
  ...(search.title ? { advanced_keywords: { title: search.title } } : {}),
  ...(search.locations.length ? { location: search.locations.map((l) => l.id) } : {}),
  ...(search.industries.length ? { industry: search.industries.map((l) => l.id) } : {}),
  // People you are not already connected to.
  network_distance: [2, 3],
});

const mapPerson = (p) => ({
  providerUserId: p.id,
  publicIdentifier: p.public_identifier || null,
  fullName: String(p.display_name || "").slice(0, 220),
  headline: String(p.headline || "").slice(0, 500),
  location: String(p.location || "").slice(0, 220),
  connected: p.network_distance === "FIRST_DEGREE",
});

async function searchPage(account, search, cursor, at = new Date()) {
  const data = await client.request("POST", `/${enc(account.provider_account_id)}/linkedin/search/people`, { query: { cursor }, body: searchBody(search) });
  await recordAction(account.id, "search", at);
  return { people: (data.data || []).map(mapPerson), cursor: data.next_cursor || null, total: data.total_count ?? null };
}

async function preview(workspaceId, userId, input) {
  const account = await requireAccount(workspaceId, userId);
  const search = parseSearch(input);
  if (!search) throw bad("Say who to look for: a job title, keywords, a location or an industry.");
  const page = await searchPage(account, search, null);
  return { total: page.total, people: page.people.slice(0, 10) };
}

/** Turns a typed location or industry into the ids LinkedIn's search takes. */
async function searchParameters(workspaceId, userId, { type, keywords } = {}) {
  const account = await requireAccount(workspaceId, userId);
  if (!["LOCATION", "INDUSTRY"].includes(type)) throw bad("Unknown search field.");
  const text = String(keywords || "").trim().slice(0, 100);
  if (text.length < 2) return [];
  const data = await client.request("GET", `/${enc(account.provider_account_id)}/linkedin/search/parameters`, { query: { type, keywords: text, limit: 10 } });
  return (data.data || []).map((x) => ({ id: x.id, name: x.name }));
}

// ---- campaigns ----

/** Validates what the wizard sends for the LinkedIn channel. */
function parseSettings(input = {}) {
  if (!client.isConfigured()) throw bad("LinkedIn is not set up on this server.", 503, "LINKEDIN_NOT_CONFIGURED");
  const note = String(input.note || "").trim();
  if (note.length > NOTE_MAX - 20) throw bad(`Keep the invitation note under ${NOTE_MAX - 20} characters; names are added to it.`);
  const messages = (Array.isArray(input.messages) ? input.messages : [])
    .map((m) => ({ body: String(m?.body || "").trim().slice(0, MESSAGE_MAX), delayDays: Math.min(Math.max(Number.parseInt(m?.delayDays, 10) || 0, 0), 60) }))
    .filter((m) => m.body)
    .slice(0, 5);
  const days = (Array.isArray(input.days) ? input.days : []).filter((d) => ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].includes(d));
  if (!days.length) throw bad("Choose at least one day for LinkedIn activity.");
  const time = /^([01]\d|2[0-3]):[0-5]\d$/;
  const windowStart = String(input.windowStart || "09:00");
  const windowEnd = String(input.windowEnd || "17:00");
  if (!time.test(windowStart) || !time.test(windowEnd) || windowEnd <= windowStart) throw bad("Choose LinkedIn hours with the end after the start.");
  const timezone = String(input.timezone || "UTC");
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch { throw bad("That time zone is not recognised."); }
  return { note, messages, days, windowStart, windowEnd, timezone, search: parseSearch(input.search) };
}

async function loadCampaign(campaignId, workspaceId) {
  const id = Number(campaignId);
  if (!Number.isInteger(id) || id <= 0) throw bad("Campaign not found.", 404);
  const { rows } = await db.query(`SELECT * FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE AND is_warmup = FALSE`, [id, workspaceId]);
  if (!rows[0]) throw bad("Campaign not found.", 404);
  if (!rows[0].linkedin_enabled) throw bad("This campaign does not use LinkedIn.");
  return rows[0];
}

/** start, pause, resume, stop */
async function act(campaignId, workspaceId, action) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const from = { start: ["pending"], pause: ["live"], resume: ["paused"], stop: ["pending", "live", "paused"] }[action];
  if (!from) throw bad("Choose start, pause, resume or stop.");
  if (!from.includes(campaign.linkedin_status)) throw bad(`LinkedIn outreach is ${campaign.linkedin_status}, so it cannot ${action}.`, 409);
  if (action === "start" || action === "resume") {
    const { rows } = await db.query(`SELECT status, provider_account_id FROM linkedin_accounts WHERE id = $1`, [campaign.linkedin_account_id]);
    if (rows[0]?.status !== "connected" || !rows[0].provider_account_id) throw bad("The LinkedIn account for this campaign is disconnected. Reconnect it under Settings, LinkedIn.", 409);
  }
  const next = { start: "live", pause: "paused", resume: "live", stop: "stopped" }[action];
  await db.query(`UPDATE campaigns SET linkedin_status = $2, linkedin_error = NULL WHERE id = $1`, [campaign.id, next]);
  await refreshCampaignStatus(campaign.id);
  return summary(campaign.id, workspaceId);
}

async function summary(campaignId, workspaceId) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const [counts, account] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'queued')::int AS queued,
         COUNT(*) FILTER (WHERE invited_at IS NOT NULL)::int AS invited,
         COUNT(*) FILTER (WHERE connected_at IS NOT NULL)::int AS connected,
         COUNT(*) FILTER (WHERE replied_at IS NOT NULL)::int AS replied,
         COUNT(*) FILTER (WHERE status IN ('skipped', 'failed'))::int AS skipped
       FROM campaign_linkedin_leads WHERE campaign_id = $1`,
      [campaign.id]
    ),
    db.query(`SELECT name, status FROM linkedin_accounts WHERE id = $1`, [campaign.linkedin_account_id]),
  ]);
  const s = campaign.linkedin_settings || {};
  return {
    status: campaign.linkedin_status,
    error: account.rows[0]?.status === "disconnected" ? "The LinkedIn account is disconnected. Reconnect it under Settings, LinkedIn." : campaign.linkedin_error,
    account: account.rows[0]?.name || null,
    schedule: { days: s.days || [], windowStart: s.windowStart, windowEnd: s.windowEnd, timezone: s.timezone },
    searching: Boolean(s.search) && !campaign.linkedin_search_done,
    progress: counts.rows[0],
    limits: limits(),
  };
}

async function listLeads(campaignId, workspaceId, { page = 1, limit: size = 25, status: filter = "" } = {}) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
  const limitNum = Math.min(Math.max(Number.parseInt(size, 10) || 25, 1), 200);
  const params = [campaign.id];
  let where = "campaign_id = $1";
  if (["queued", "invited", "connected", "replied", "completed", "skipped", "failed"].includes(filter)) {
    params.push(filter);
    where += " AND status = $2";
  }
  const [items, total] = await Promise.all([
    db.query(`SELECT * FROM campaign_linkedin_leads WHERE ${where} ORDER BY replied_at DESC NULLS LAST, id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limitNum, (pageNum - 1) * limitNum]),
    db.query(`SELECT COUNT(*)::int AS count FROM campaign_linkedin_leads WHERE ${where}`, params),
  ]);
  return {
    items: items.rows.map((r) => ({
      id: r.id, fullName: r.full_name || r.public_identifier || "", headline: r.headline || r.company || "", location: r.location || "",
      profileUrl: r.public_identifier ? `https://www.linkedin.com/in/${enc(r.public_identifier)}` : null,
      source: r.source, status: r.status, skippedReason: r.skipped_reason, messagesSent: r.message_step,
      invitedAt: r.invited_at, connectedAt: r.connected_at, lastReply: r.last_reply, repliedAt: r.replied_at,
    })),
    page: pageNum,
    limit: limitNum,
    total: total.rows[0].count,
    totalPages: Math.max(1, Math.ceil(total.rows[0].count / limitNum)),
  };
}

module.exports = {
  isConfigured: client.isConfigured, limits, recordAction, searchPage,
  status, connect, completeConnect, bindAccount, disconnect, setAccountStatus, requireAccount,
  preview, searchParameters,
  parseSettings, act, summary, listLeads,
};
