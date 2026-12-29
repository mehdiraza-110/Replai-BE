// Runs LinkedIn campaigns. Every tick each connected account does at most one outbound thing (a follow-up, an
// invitation, or a page of search), then waits an irregular few minutes. Nothing goes out after the person has replied.
const db = require("../../config/db.config");
const client = require("./unipile.client");
const linkedin = require("./linkedin.service");
const { refreshCampaignStatus } = require("../channelStatus");
const { isWithinSendingWindow } = require("../campaignSend.service");

const enc = encodeURIComponent;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const ACCEPT_CHECK_EVERY = 8 * HOUR;
const REPLY_CHECK_EVERY = 4 * HOUR;
const INVITE_EXPIRES = 21 * DAY;
const PROFILE_PER_DAY = 80;
const SEARCH_PER_DAY = 30;
const OPT_OUT_REASONS = ["unsubscribed", "complained", "manual"];

const spacing = (now) => new Date(now.getTime() + 3 * 60_000 + Math.floor(Math.random() * 7 * 60_000));

function render(template, lead) {
  const first = String(lead.full_name || "").trim().split(/\s+/)[0] || "there";
  const values = { firstName: first, fullName: lead.full_name || first, company: lead.company || "your company" };
  return String(template || "").replace(/\{\{\s*(firstName|fullName|company)\s*\}\}/g, (_, key) => values[key]);
}

/** "https://www.linkedin.com/in/jane-doe-123/" -> "jane-doe-123" */
function profileSlug(value) {
  const match = String(value || "").match(/linkedin\.com\/in\/([^/?#\s"']+)/i);
  if (!match) return null;
  try { return decodeURIComponent(match[1]).slice(0, 200); } catch { return match[1].slice(0, 200); }
}

const used = async (accountId, kind, sinceMs, now) =>
  (await db.query(`SELECT COUNT(*)::int AS n FROM linkedin_actions WHERE account_id = $1 AND kind = $2 AND created_at > $3`, [accountId, kind, new Date(now.getTime() - sinceMs)])).rows[0].n;

const set = (id, columns) => {
  const keys = Object.keys(columns);
  return db.query(`UPDATE campaign_linkedin_leads SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(", ")} WHERE id = $1`, [id, ...keys.map((k) => columns[k])]);
};

/** Adds campaign leads that have a profile link, drops removed ones and stops people who opted out of email. */
async function syncLeads(campaign) {
  await db.query(`DELETE FROM campaign_linkedin_leads WHERE campaign_id = $1 AND source = 'import' AND campaign_lead_id IS NULL AND status = 'queued'`, [campaign.id]);
  const { rows } = await db.query(
    `SELECT cl.id, cl.email, cl.full_name, cl.first_name, cl.last_name, cl.company, cl.raw_data::text AS raw,
       (SELECT lc.linkedin_url FROM lead_contacts lc WHERE lc.workspace_id = $2 AND lc.email = cl.email AND lc.linkedin_url IS NOT NULL LIMIT 1) AS linkedin_url
     FROM campaign_leads cl
     WHERE cl.campaign_id = $1 AND NOT EXISTS (SELECT 1 FROM campaign_linkedin_leads l WHERE l.campaign_id = $1 AND l.campaign_lead_id = cl.id)`,
    [campaign.id, campaign.workspace_id]
  );
  for (const lead of rows) {
    const slug = profileSlug(lead.linkedin_url) || profileSlug(lead.raw);
    if (!slug) continue;
    const name = lead.full_name || [lead.first_name, lead.last_name].filter(Boolean).join(" ") || null;
    await db.query(
      `INSERT INTO campaign_linkedin_leads (campaign_id, workspace_id, campaign_lead_id, source, public_identifier, full_name, company)
       VALUES ($1, $2, $3, 'import', $4, $5, $6) ON CONFLICT DO NOTHING`,
      [campaign.id, campaign.workspace_id, lead.id, slug, name, lead.company]
    );
  }
  await db.query(
    `UPDATE campaign_linkedin_leads l SET status = 'skipped', skipped_reason = 'Opted out', next_message_at = NULL
     FROM campaign_leads cl JOIN suppressions s ON s.email = cl.email AND s.reason = ANY($2::text[])
     WHERE l.campaign_id = $1 AND cl.id = l.campaign_lead_id AND s.workspace_id = l.workspace_id AND l.status IN ('queued', 'invited', 'connected')`,
    [campaign.id, OPT_OUT_REASONS]
  );
}

async function markReplied(lead, message, chatId, at) {
  await set(lead.id, { status: "replied", last_reply: String(message || "").slice(0, 4000), replied_at: at, next_message_at: null, chat_id: chatId || lead.chat_id });
}

/** True when the person has written back in this lead's chat. */
async function checkReply(account, lead, now) {
  if (!lead.chat_id) return false;
  const data = await client.request("GET", `/${enc(account.provider_account_id)}/chats/${enc(lead.chat_id)}/messages`, { query: { limit: 20 } });
  const reply = (data.data || []).find((m) => !m.is_sender && !m.is_event);
  await set(lead.id, { last_checked_at: now });
  if (!reply) return false;
  await markReplied(lead, reply.text, lead.chat_id, reply.timestamp || now);
  return true;
}

async function markConnected(lead, settings, now) {
  const first = settings.messages?.[0];
  await set(lead.id, {
    status: first ? "connected" : "completed", connected_at: now, last_checked_at: now,
    next_message_at: first ? new Date(now.getTime() + first.delayDays * DAY) : null,
  });
}

const getProfile = async (account, identifier, now) => {
  await linkedin.recordAction(account.id, "profile", now);
  return client.request("GET", `/${enc(account.provider_account_id)}/users/${enc(identifier)}`, { query: { variant: "linkedin_classic" } });
};

/** Looks at one pending invitation and one quiet conversation. Reading only. */
async function checkProgress(account, campaign, now) {
  const invited = (await db.query(
    `SELECT * FROM campaign_linkedin_leads WHERE campaign_id = $1 AND status = 'invited' AND (last_checked_at IS NULL OR last_checked_at <= $2)
     ORDER BY last_checked_at NULLS FIRST, id LIMIT 1`,
    [campaign.id, new Date(now.getTime() - ACCEPT_CHECK_EVERY)]
  )).rows[0];
  if (invited && (await used(account.id, "profile", DAY, now)) < PROFILE_PER_DAY) {
    const profile = await getProfile(account, invited.provider_user_id, now);
    if (profile?.specifics?.network_distance === "FIRST_DEGREE") await markConnected(invited, campaign.linkedin_settings, now);
    else if (now - new Date(invited.invited_at) > INVITE_EXPIRES) await set(invited.id, { status: "skipped", skipped_reason: "Invitation not accepted", last_checked_at: now });
    else await set(invited.id, { last_checked_at: now });
  }
  const talking = (await db.query(
    `SELECT * FROM campaign_linkedin_leads WHERE campaign_id = $1 AND chat_id IS NOT NULL AND status IN ('connected', 'completed')
       AND (last_checked_at IS NULL OR last_checked_at <= $2) ORDER BY last_checked_at NULLS FIRST, id LIMIT 1`,
    [campaign.id, new Date(now.getTime() - REPLY_CHECK_EVERY)]
  )).rows[0];
  if (talking) await checkReply(account, talking, now);
}

async function sendFollowUp(account, campaign, now) {
  const lead = (await db.query(
    `SELECT * FROM campaign_linkedin_leads WHERE campaign_id = $1 AND status = 'connected' AND next_message_at <= $2 ORDER BY next_message_at, id LIMIT 1`,
    [campaign.id, now]
  )).rows[0];
  if (!lead) return false;
  if (await checkReply(account, lead, now)) return false;
  const messages = campaign.linkedin_settings.messages || [];
  const message = messages[lead.message_step];
  if (!message) { await set(lead.id, { status: "completed", next_message_at: null }); return false; }

  // Claimed before sending: if the request's outcome is unknown the message is not sent twice.
  const following = messages[lead.message_step + 1];
  await set(lead.id, {
    message_step: lead.message_step + 1,
    status: following ? "connected" : "completed",
    next_message_at: following ? new Date(now.getTime() + Math.max(following.delayDays, 1) * DAY) : null,
  });
  await linkedin.recordAction(account.id, "message", now);
  const text = render(message.body, lead);
  const base = `/${enc(account.provider_account_id)}`;
  const sent = lead.chat_id
    ? await client.request("POST", `${base}/chats/${enc(lead.chat_id)}/messages/send`, { body: { text } })
    : await client.request("POST", `${base}/inboxes/CLASSIC_PRIMARY/chats/send`, { body: { users_ids: lead.provider_user_id, text } });
  if (sent?.chat_id) await set(lead.id, { chat_id: sent.chat_id });
  return true;
}

async function invite(account, campaign, now) {
  const { invitesPerDay, invitesPerWeek } = linkedin.limits();
  if ((await used(account.id, "invite", DAY, now)) >= invitesPerDay || (await used(account.id, "invite", 7 * DAY, now)) >= invitesPerWeek) return false;
  if ((await used(account.id, "profile", DAY, now)) >= PROFILE_PER_DAY) return false;
  const lead = (await db.query(`SELECT * FROM campaign_linkedin_leads WHERE campaign_id = $1 AND status = 'queued' ORDER BY id LIMIT 1`, [campaign.id])).rows[0];
  if (!lead) return false;

  let profile;
  try {
    profile = await getProfile(account, lead.provider_user_id || lead.public_identifier, now);
  } catch (error) {
    if (error.upstream?.status !== 404 && error.upstream?.status !== 422) throw error;
    await set(lead.id, { status: "skipped", skipped_reason: "Profile not found" });
    return true;
  }
  // Someone already being reached by another campaign of this account must not get a second invitation.
  const elsewhere = await db.query(
    `SELECT 1 FROM campaign_linkedin_leads l JOIN campaigns c ON c.id = l.campaign_id
     WHERE c.linkedin_account_id = $1 AND l.id <> $2 AND l.provider_user_id = $3 AND (l.invited_at IS NOT NULL OR l.connected_at IS NOT NULL) LIMIT 1`,
    [account.id, lead.id, profile.id]
  );
  if (elsewhere.rows[0]) { await set(lead.id, { status: "skipped", skipped_reason: "Already contacted in another campaign" }); return true; }
  try {
    await set(lead.id, {
      provider_user_id: profile.id,
      public_identifier: profile.public_identifier || lead.public_identifier,
      full_name: lead.full_name || profile.display_name || null,
    });
  } catch (error) {
    if (error.code !== "23505") throw error;
    await set(lead.id, { status: "skipped", skipped_reason: "Same person as another lead" });
    return true;
  }
  if (profile.specifics?.network_distance === "FIRST_DEGREE") {
    await markConnected(lead, campaign.linkedin_settings, now);
    return true;
  }

  const note = render(campaign.linkedin_settings.note, { ...lead, full_name: lead.full_name || profile.display_name }).slice(0, 300);
  const send = (withNote) => client.request("POST", `/${enc(account.provider_account_id)}/users/me/relation-requests`, { body: { user_id: profile.id, ...(withNote && note ? { message: note } : {}) } });
  // Claimed first, so an unknown outcome is never retried into a second invitation.
  await set(lead.id, { status: "invited", invited_at: now, last_checked_at: now });
  await linkedin.recordAction(account.id, "invite", now);
  try {
    try {
      await send(true);
    } catch (error) {
      // Free accounts get only a few notes a month; invite without one.
      if (!/custom message/i.test(error.upstream?.detail || "")) throw error;
      await send(false);
    }
  } catch (error) {
    const u = error.upstream || {};
    if (u.status === 409) return true; // an invitation is already pending
    if (u.status === 422) await set(lead.id, { status: "skipped", skipped_reason: "Invited recently", invited_at: null });
    else if (u.status === 0 || u.status >= 500) return true;
    else {
      await set(lead.id, { status: "queued", invited_at: null });
      throw error;
    }
  }
  return true;
}

/** Fetches the next page of search results when the queue is running low. */
async function findLeads(account, campaign, now) {
  const search = campaign.linkedin_settings.search;
  if (!search || campaign.linkedin_search_done) return false;
  const { rows } = await db.query(
    `SELECT COUNT(*) FILTER (WHERE status = 'queued')::int AS queued, COUNT(*) FILTER (WHERE source = 'search')::int AS found
     FROM campaign_linkedin_leads WHERE campaign_id = $1`,
    [campaign.id]
  );
  const room = search.maxLeads - rows[0].found;
  if (rows[0].queued >= 10 && rows[0].found > 0) return false;
  if ((await used(account.id, "search", DAY, now)) >= SEARCH_PER_DAY) return false;
  let added = 0;
  let page = { people: [], cursor: null };
  if (room > 0) {
    page = await linkedin.searchPage(account, search, campaign.linkedin_search_cursor, now);
    for (const p of page.people) {
      if (added >= room || p.connected) continue;
      const { rowCount } = await db.query(
        `INSERT INTO campaign_linkedin_leads (campaign_id, workspace_id, source, provider_user_id, public_identifier, full_name, headline, location)
         SELECT $1::int, $2::int, 'search', $3::varchar, $4::varchar, $5::varchar, $6::varchar, $7::varchar
         WHERE NOT EXISTS (SELECT 1 FROM campaign_linkedin_leads l JOIN campaigns c ON c.id = l.campaign_id WHERE c.linkedin_account_id = $8 AND l.provider_user_id = $3::varchar)
         ON CONFLICT DO NOTHING`,
        [campaign.id, campaign.workspace_id, p.providerUserId, p.publicIdentifier, p.fullName, p.headline, p.location, account.id]
      );
      added += rowCount;
    }
  }
  const done = !page.cursor || added >= room;
  await db.query(`UPDATE campaigns SET linkedin_search_cursor = $2, linkedin_search_done = $3 WHERE id = $1`, [campaign.id, page.cursor, done]);
  return true;
}

async function completeIfDone(campaign) {
  const current = (await db.query(`SELECT linkedin_search_done FROM campaigns WHERE id = $1`, [campaign.id])).rows[0];
  if (campaign.linkedin_settings.search && !current.linkedin_search_done) return;
  const open = await db.query(`SELECT 1 FROM campaign_linkedin_leads WHERE campaign_id = $1 AND status IN ('queued', 'invited', 'connected') LIMIT 1`, [campaign.id]);
  if (open.rows[0]) return;
  await db.query(`UPDATE campaigns SET linkedin_status = 'completed' WHERE id = $1 AND linkedin_status = 'live'`, [campaign.id]);
  await refreshCampaignStatus(campaign.id);
}

async function runAccount(account, campaigns, now) {
  let acted = false;
  for (const campaign of campaigns) {
    try {
      await syncLeads(campaign);
      const s = campaign.linkedin_settings;
      // Everything, reading included, happens in the campaign's working hours.
      if (!isWithinSendingWindow({ timezone: s.timezone, sending_days: s.days, window_start: s.windowStart, window_end: s.windowEnd }, now)) continue;
      await checkProgress(account, campaign, now);
      if (!acted && (!account.next_action_at || new Date(account.next_action_at) <= now)) {
        acted = (await sendFollowUp(account, campaign, now)) || (await invite(account, campaign, now)) || (await findLeads(account, campaign, now));
        if (acted) await db.query(`UPDATE linkedin_accounts SET next_action_at = $2 WHERE id = $1`, [account.id, spacing(now)]);
      }
      await completeIfDone(campaign);
      await db.query(`UPDATE campaigns SET linkedin_error = NULL WHERE id = $1 AND linkedin_error IS NOT NULL`, [campaign.id]);
    } catch (error) {
      const u = error.upstream || {};
      await db.query(`UPDATE campaigns SET linkedin_error = $2 WHERE id = $1`, [campaign.id, String(error.message).slice(0, 500)]);
      if (u.status === 401) {
        await db.query(`UPDATE linkedin_accounts SET status = 'disconnected' WHERE id = $1`, [account.id]);
        return;
      }
      if (u.status === 429 || u.status === 403) {
        // LinkedIn says slow down: leave the whole account alone for a while.
        await db.query(`UPDATE linkedin_accounts SET next_action_at = $2 WHERE id = $1`, [account.id, new Date(now.getTime() + (u.status === 429 ? HOUR : DAY))]);
        return;
      }
      console.error(`LinkedIn campaign ${campaign.id}:`, error.message);
    }
  }
}

let ticking = false;
async function tick(now = new Date()) {
  if (!client.isConfigured() || ticking) return;
  ticking = true;
  try {
    const { rows } = await db.query(
      `SELECT c.*, a.id AS a_id, a.provider_account_id, a.next_action_at FROM campaigns c
       JOIN linkedin_accounts a ON a.id = c.linkedin_account_id AND a.status = 'connected' AND a.provider_account_id IS NOT NULL
       JOIN workspaces w ON w.id = c.workspace_id AND w.status <> 'suspended'
       WHERE c.linkedin_enabled AND c.linkedin_status = 'live' AND c.is_deleted = FALSE
       ORDER BY random()`
    );
    const accounts = new Map();
    for (const c of rows) {
      if (!accounts.has(c.a_id)) accounts.set(c.a_id, { account: { id: c.a_id, provider_account_id: c.provider_account_id, next_action_at: c.next_action_at }, campaigns: [] });
      accounts.get(c.a_id).campaigns.push(c);
    }
    for (const { account, campaigns } of accounts.values()) await runAccount(account, campaigns, now);
  } finally {
    ticking = false;
  }
}

// ---- webhooks ----

/** Unipile's signature: `t=<unix seconds>,v0=<hex hmac of "t.body">`. */
function verifySignature(rawBody, header, now = Date.now()) {
  const crypto = require("crypto");
  const secret = String(process.env.UNIPILE_WEBHOOK_SECRET || "").trim();
  if (!secret || !rawBody) return false;
  const parts = Object.fromEntries(String(header || "").split(",").map((p) => p.trim().split("=")));
  if (!parts.t || !parts.v0 || Math.abs(now / 1000 - Number(parts.t)) > 300) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${parts.t}.`).update(rawBody).digest("hex"));
  const given = Buffer.from(parts.v0);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

async function handleEvent(event, now = new Date()) {
  const type = String(event?.type || "");
  const accountId = event?.account_id;
  const payload = event?.payload || {};
  if (type === "account.add" || type === "account.reconnect") {
    if (payload.state) await linkedin.bindAccount(payload.state, accountId).catch((error) => console.warn(`LinkedIn connect webhook: ${error.message}`));
    else if (type === "account.reconnect") await linkedin.setAccountStatus(accountId, "connected");
  } else if (type === "account.status.disconnected" || type === "account.remove") {
    await linkedin.setAccountStatus(accountId, "disconnected");
  } else if (type === "account.status.running") {
    await linkedin.setAccountStatus(accountId, "connected");
  } else if (type === "message.new" && !payload.is_sender && !payload.is_event) {
    const { rows } = await db.query(
      `SELECT l.* FROM campaign_linkedin_leads l JOIN campaigns c ON c.id = l.campaign_id JOIN linkedin_accounts a ON a.id = c.linkedin_account_id
       WHERE a.provider_account_id = $1 AND (l.chat_id = $2 OR l.provider_user_id = $3) AND (l.invited_at IS NOT NULL OR l.connected_at IS NOT NULL)`,
      [accountId, payload.chat_id || "", payload.sender_id || ""]
    );
    for (const lead of rows) await markReplied(lead, payload.text, payload.chat_id, payload.timestamp || now);
  } else if (type === "relation.new") {
    const { rows } = await db.query(
      `SELECT l.*, c.linkedin_settings FROM campaign_linkedin_leads l JOIN campaigns c ON c.id = l.campaign_id JOIN linkedin_accounts a ON a.id = c.linkedin_account_id
       WHERE a.provider_account_id = $1 AND l.provider_user_id = $2 AND l.status = 'invited'`,
      [accountId, payload.user?.id || ""]
    );
    for (const lead of rows) await markConnected(lead, lead.linkedin_settings, now);
  }
}

module.exports = { tick, verifySignature, handleEvent, profileSlug, render };
