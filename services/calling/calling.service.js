// Calling for campaigns. CloseVybe places the calls; this keeps a mirror of their state in campaign_calls.
const crypto = require("crypto");
const db = require("../../config/db.config");
const client = require("./closeVybe.client");
const { encryptSecret, decryptSecret } = require("../../utils/secretBox.util");
const { normalizePhone } = require("../sms.service");
const { refreshCampaignStatus } = require("../channelStatus");

const LEAD_BATCH = 1000;
const FIRST_LAUNCH_MAX = 2000; // CloseVybe's limit on one campaign create
const ADD_BATCH = 5000;
// A hard bounce says the address is bad, not that the person does not want a call.
const OPT_OUT_REASONS = ["unsubscribed", "complained", "manual"];

const bad = (message, statusCode = 400, code = "CALLING_INVALID") => Object.assign(new Error(message), { statusCode, code });
const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));
const monthlyMinutes = () => {
  const n = Number.parseInt(process.env.CALLING_MONTHLY_MINUTES, 10);
  return Number.isFinite(n) && n >= 0 ? n : 100;
};

// ---- the workspace's CloseVybe account ----

async function provision(workspaceId) {
  const { rows: ws } = await db.query(`SELECT name FROM workspaces WHERE id = $1`, [workspaceId]);
  const { rows: existing } = await db.query(`SELECT webhook_key FROM workspace_calling WHERE workspace_id = $1`, [workspaceId]);
  const webhookKey = existing[0]?.webhook_key || crypto.randomBytes(24).toString("hex");
  const publicBase = String(process.env.APP_BASE_URL || "").replace(/\/+$/, "");
  // external_id carries the environment, so a test server can never take over a production workspace's account.
  const data = await client.request("POST", "/partner/accounts", {
    body: {
      partner: "sendvybe",
      external_id: `${process.env.CALLING_ENVIRONMENT || "default"}-${workspaceId}`,
      name: String(ws[0]?.name || `Workspace ${workspaceId}`).slice(0, 160),
      monthly_minutes: monthlyMinutes(),
      ...(publicBase.startsWith("https://") ? { webhook_url: `${publicBase}/api/v1/calling/webhook/${webhookKey}` } : {}),
    },
  });
  await db.query(
    `INSERT INTO workspace_calling (workspace_id, account_id, token_encrypted, webhook_key, webhook_secret_encrypted)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id) DO UPDATE SET account_id = $2, token_encrypted = $3, webhook_secret_encrypted = $5`,
    [workspaceId, data.account_id, encryptSecret(data.token), webhookKey, data.webhook_secret ? encryptSecret(data.webhook_secret) : null]
  );
  return data.token;
}

/** A request as this workspace. Creates the account on first use and replaces a rejected key once. */
async function call(workspaceId, method, path, body) {
  const { rows } = await db.query(`SELECT token_encrypted FROM workspace_calling WHERE workspace_id = $1`, [workspaceId]);
  const token = rows[0] ? decryptSecret(rows[0].token_encrypted) : await provision(workspaceId);
  try {
    return await client.request(method, path, { token, body });
  } catch (error) {
    if (error.code !== "CALLING_TOKEN_REJECTED" || !rows[0]) throw error;
    return client.request(method, path, { token: await provision(workspaceId), body });
  }
}

// ---- setup: status, phone numbers, agents ----

async function status(workspaceId) {
  if (!client.isConfigured()) return { enabled: false };
  const data = await call(workspaceId, "GET", "/partner/status");
  return {
    enabled: true,
    monthlyMinutes: data.monthly_minutes,
    usedSeconds: data.used_seconds,
    blockedReason: data.blocked_reason,
    phones: data.phones.map((p) => ({ id: p.id, number: p.number, label: p.label, ready: p.outbound_ready })),
  };
}

async function addPhone(workspaceId, { number, label, accountSid, authToken } = {}) {
  const e164 = normalizePhone(number);
  if (!e164) throw bad("Enter the number with its country code, for example +14155550123.");
  if (!String(accountSid || "").trim() || !String(authToken || "").trim()) throw bad("Enter the Twilio Account SID and Auth Token.");
  // The Twilio credentials are passed through to CloseVybe and never stored here.
  await call(workspaceId, "POST", "/settings/phones/import-twilio", {
    number: e164, label: String(label || "").trim().slice(0, 40), account_sid: String(accountSid).trim(), auth_token: String(authToken).trim(),
  });
  return status(workspaceId);
}

async function removePhone(workspaceId, phoneId) {
  const id = Number(phoneId);
  if (!Number.isInteger(id) || id <= 0) throw bad("Phone number not found.", 404);
  await call(workspaceId, "DELETE", `/settings/phones/${id}`);
  return status(workspaceId);
}

const mapAgent = (a) => ({
  id: a.id,
  name: a.name,
  companyName: a.company_name,
  industry: a.industry,
  openingMessage: a.settings?.opening_message || "",
  prompt: a.prompt || "",
  language: a.language,
  canPhone: a.channel === "phone" || a.channel === "hybrid",
});

async function listAgents(workspaceId) {
  const data = await call(workspaceId, "GET", "/agents");
  return (data?.items || []).map(mapAgent).filter((a) => a.canPhone);
}

const DEFAULT_SETTINGS = {
  opening_message: "", widget_trigger: "delay", creativity: 30, patience: 40, stability: 50, voice_speed: 100,
  conversation_style: "casual", sentence_fillers: false, language_mismatch_action: "continue", background_audio: false, followup_attempts: 2,
};

function agentFields(input) {
  const text = (v, max, what, min = 1) => {
    const t = String(v || "").trim();
    if (t.length < min) throw bad(min > 1 ? `Write at least ${min} characters for ${what}.` : `Enter ${what}.`);
    return t.slice(0, max);
  };
  return {
    name: text(input.name, 200, "the agent's name"),
    company_name: text(input.companyName, 200, "your company name"),
    industry: text(input.industry, 200, "your industry"),
    prompt: text(input.prompt, 20000, "the call instructions", 20),
    openingMessage: String(input.openingMessage || "").trim().slice(0, 300),
    language: String(input.language || "English").slice(0, 40),
    timezone: String(input.timezone || "UTC").slice(0, 60),
  };
}

async function createAgent(workspaceId, input = {}) {
  const { openingMessage, ...f } = agentFields(input);
  const agent = await call(workspaceId, "POST", "/agents", {
    ...f, build_mode: "prompt", channel: "phone", nickname: "", voice_id: "voice-natasha", use_speech_to_speech: false,
    role: "outbound", scoring_template_id: null, settings: { ...DEFAULT_SETTINGS, opening_message: openingMessage },
  });
  return mapAgent(agent);
}

async function updateAgent(workspaceId, agentId, input = {}) {
  const id = Number(agentId);
  if (!Number.isInteger(id) || id <= 0) throw bad("Agent not found.", 404);
  const current = await call(workspaceId, "GET", `/agents/${id}`);
  // Agents made in CloseVybe can lack an industry, and may not be in English: only send what was filled in.
  const name = String(input.name || "").trim();
  const prompt = String(input.prompt || "").trim();
  if (!name) throw bad("Enter the agent's name.");
  if (prompt.length < 20) throw bad("Write at least 20 characters for the call instructions.");
  const optional = { company_name: input.companyName, industry: input.industry, language: input.language };
  const changes = { name: name.slice(0, 200), prompt: prompt.slice(0, 20000) };
  for (const [key, value] of Object.entries(optional)) if (String(value || "").trim()) changes[key] = String(value).trim().slice(0, key === "language" ? 40 : 200);
  const agent = await call(workspaceId, "PATCH", `/agents/${id}`, {
    ...changes, settings: { ...DEFAULT_SETTINGS, ...current.settings, opening_message: String(input.openingMessage || "").trim().slice(0, 300) },
  });
  return mapAgent(agent);
}

// ---- campaign settings ----

/** Validates what the wizard sends and returns CloseVybe's schedule shape. */
function parseCallSettings(input = {}) {
  if (!client.isConfigured()) throw bad("Calling is not set up on this server.", 503, "CALLING_NOT_CONFIGURED");
  const agentId = Number(input.agentId);
  if (!Number.isInteger(agentId) || agentId <= 0) throw bad("Choose the agent that will make the calls.");
  const days = Array.from(new Set((Array.isArray(input.days) ? input.days : []).map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))).sort();
  if (!days.length) throw bad("Choose at least one day to call on.");
  const hour = /^([01]\d|2[0-3]):00$/;
  const windowStart = String(input.windowStart || "09:00");
  const windowEnd = String(input.windowEnd || "17:00");
  if (!hour.test(windowStart) || !hour.test(windowEnd) || windowEnd <= windowStart) throw bad("Choose calling hours on the hour, with the end after the start.");
  const timezone = String(input.timezone || "UTC");
  try { new Intl.DateTimeFormat("en-US", { timeZone: timezone }); } catch { throw bad("That time zone is not recognised."); }
  const attempts = Number(input.maxAttempts);
  return {
    agentId,
    // "fixed": imported leads carry no time zone of their own.
    schedule: { start_mode: "now", start_at: null, days, window_start: windowStart, window_end: windowEnd, tz_mode: "fixed", timezone, max_attempts: attempts >= 1 && attempts <= 5 ? Math.floor(attempts) : 1 },
  };
}

async function loadCampaign(campaignId, workspaceId) {
  const id = Number(campaignId);
  if (!Number.isInteger(id) || id <= 0) throw bad("Campaign not found.", 404);
  const { rows } = await db.query(
    `SELECT * FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE AND is_warmup = FALSE`,
    [id, workspaceId]
  );
  if (!rows[0]) throw bad("Campaign not found.", 404);
  if (!rows[0].call_enabled) throw bad("This campaign does not make calls.");
  return rows[0];
}

/** Runs one change to a campaign's calls at a time, across processes. */
async function withCampaignLock(campaignId, fn) {
  const lock = await db.getClient();
  try {
    await lock.query("SELECT pg_advisory_lock(7039, $1)", [campaignId]);
    return await fn();
  } finally {
    await lock.query("SELECT pg_advisory_unlock(7039, $1)", [campaignId]).catch(() => {});
    lock.release();
  }
}

async function setCallState(campaignId, callStatus, error = null) {
  await db.query(`UPDATE campaigns SET call_status = $2, call_error = $3, updated_at = NOW() WHERE id = $1`, [campaignId, callStatus, error ? String(error).slice(0, 500) : null]);
  await refreshCampaignStatus(campaignId);
}

// ---- leads ----

/** Gives every campaign lead without one a campaign_calls row, skipping the ones that cannot be called. */
async function prepareRows(campaign) {
  const { rows } = await db.query(
    `SELECT cl.id, cl.phone, EXISTS (SELECT 1 FROM suppressions s WHERE s.workspace_id = $2 AND s.email = cl.email AND s.reason = ANY($3::text[])) AS opted_out
     FROM campaign_leads cl LEFT JOIN campaign_calls cc ON cc.campaign_lead_id = cl.id
     WHERE cl.campaign_id = $1 AND cc.campaign_lead_id IS NULL ORDER BY cl.id`,
    [campaign.id, campaign.workspace_id, OPT_OUT_REASONS]
  );
  if (!rows.length) return;
  const taken = new Set((await db.query(`SELECT phone FROM campaign_calls WHERE campaign_id = $1 AND phone IS NOT NULL`, [campaign.id])).rows.map((r) => r.phone));
  const prepared = rows.map((lead) => {
    const phone = normalizePhone(lead.phone);
    let reason = null;
    if (!phone) reason = "No usable phone number";
    else if (lead.opted_out) reason = "Opted out";
    else if (taken.has(phone)) reason = "Same number as another lead";
    if (phone && !reason) taken.add(phone);
    return { id: lead.id, phone, status: reason ? "skipped" : "pending", reason };
  });
  await db.query(
    `INSERT INTO campaign_calls (campaign_lead_id, campaign_id, workspace_id, phone, status, skipped_reason)
     SELECT t.id, $1, $2, t.phone, t.status, t.reason
     FROM unnest($3::int[], $4::text[], $5::text[], $6::text[]) AS t(id, phone, status, reason)
     ON CONFLICT DO NOTHING`,
    [campaign.id, campaign.workspace_id, prepared.map((p) => p.id), prepared.map((p) => p.phone), prepared.map((p) => p.status), prepared.map((p) => p.reason)]
  );
}

/** Sends pending rows to CloseVybe and records the lead id it gives each one. Returns the new lead ids. */
async function pushPending(campaign) {
  const { rows } = await db.query(
    `SELECT cc.campaign_lead_id AS id, cc.phone, cl.email, cl.first_name, cl.last_name, cl.full_name, cl.company
     FROM campaign_calls cc JOIN campaign_leads cl ON cl.id = cc.campaign_lead_id
     WHERE cc.campaign_id = $1 AND cc.status = 'pending' ORDER BY cl.id`,
    [campaign.id]
  );
  const ids = [];
  for (const batch of chunks(rows, LEAD_BATCH)) {
    const data = await call(campaign.workspace_id, "PUT", "/partner/leads", {
      leads: batch.map((r) => ({
        external_id: String(r.id),
        first_name: String(r.first_name || String(r.full_name || "").split(/\s+/)[0] || "").slice(0, 120),
        last_name: String(r.last_name || "").slice(0, 120),
        email: r.email,
        phone: r.phone,
        business_name: String(r.company || "").slice(0, 200),
      })),
    });
    if (data.leads.length) {
      await db.query(
        `UPDATE campaign_calls cc SET remote_lead_id = t.lead_id, updated_at = NOW()
         FROM unnest($1::int[], $2::int[]) AS t(id, lead_id) WHERE cc.campaign_lead_id = t.id`,
        [data.leads.map((l) => Number(l.external_id)), data.leads.map((l) => l.lead_id)]
      );
      ids.push(...data.leads.map((l) => l.lead_id));
    }
    for (const r of data.rejected) {
      await db.query(`UPDATE campaign_calls SET status = 'skipped', skipped_reason = $2 WHERE campaign_lead_id = $1`, [Number(r.external_id), r.reason.slice(0, 160)]);
    }
  }
  return Array.from(new Set(ids));
}

const markQueued = (campaignId, leadIds) =>
  db.query(`UPDATE campaign_calls SET status = 'queued', updated_at = NOW() WHERE campaign_id = $1 AND status = 'pending' AND remote_lead_id = ANY($2::int[])`, [campaignId, leadIds]);

/** Launches the campaign's calls, or queues newly added leads on calls already launched. */
async function dispatch(campaignId, workspaceId) {
  return withCampaignLock(Number(campaignId), async () => {
    const campaign = await loadCampaign(campaignId, workspaceId);
    if (campaign.call_status === "stopped") throw bad("Calls for this campaign were stopped.");
    await prepareRows(campaign);
    let ids = await pushPending(campaign);
    let remoteId = campaign.call_campaign_id;
    if (!remoteId) {
      if (!ids.length) throw bad("None of the leads has a usable phone number.");
      const first = ids.slice(0, FIRST_LAUNCH_MAX);
      const name = String(campaign.name).slice(0, 80);
      const created = await call(workspaceId, "POST", "/campaigns", {
        name: name.length < 2 ? `Campaign ${campaign.id}` : name, agent_id: campaign.call_agent_id, lead_ids: first, schedule: campaign.call_schedule, launch: true,
      });
      remoteId = created.id;
      await db.query(`UPDATE campaigns SET call_campaign_id = $2 WHERE id = $1`, [campaign.id, remoteId]);
      await setCallState(campaign.id, created.status);
      await markQueued(campaign.id, first);
      ids = ids.slice(FIRST_LAUNCH_MAX);
    }
    for (const batch of chunks(ids, ADD_BATCH)) {
      await call(workspaceId, "POST", `/partner/campaigns/${remoteId}/leads`, { lead_ids: batch });
      await markQueued(campaign.id, batch);
    }
    await pull({ ...campaign, call_campaign_id: remoteId });
    return summary(campaign.id, workspaceId);
  });
}

/** dispatch() for places where a calling failure must not undo the work already done (campaign create, adding leads). */
async function tryDispatch(campaignId, workspaceId) {
  try {
    await dispatch(campaignId, workspaceId);
    return null;
  } catch (error) {
    await db.query(
      `UPDATE campaigns SET call_error = $2, call_status = CASE WHEN call_campaign_id IS NULL THEN 'error' ELSE call_status END WHERE id = $1`,
      [campaignId, error.message.slice(0, 500)]
    );
    await refreshCampaignStatus(campaignId);
    return error.message;
  }
}

/** start (first launch or retry), pause, resume, stop */
async function act(campaignId, workspaceId, action) {
  if (!["start", "pause", "resume", "stop"].includes(action)) throw bad("Choose start, pause, resume or stop.");
  if (action === "start") return dispatch(campaignId, workspaceId);
  const campaign = await loadCampaign(campaignId, workspaceId);
  if (!campaign.call_campaign_id) {
    if (action !== "stop") throw bad("Calls have not started yet.");
    await setCallState(campaign.id, "stopped");
    return summary(campaign.id, workspaceId);
  }
  const data = await call(workspaceId, "POST", `/campaigns/${campaign.call_campaign_id}/actions`, { action });
  await setCallState(campaign.id, action === "stop" ? "stopped" : data.status);
  return summary(campaign.id, workspaceId);
}

/** Before a campaign is deleted here, its calls must end there. A campaign that already ended is fine. */
async function stopForDelete(campaign) {
  if (!campaign.call_campaign_id || !["live", "paused", "scheduled"].includes(campaign.call_status)) return;
  try {
    await call(campaign.workspace_id, "POST", `/campaigns/${campaign.call_campaign_id}/actions`, { action: "stop" });
  } catch (error) {
    if (error.statusCode !== 409 && error.statusCode !== 404) throw bad(`The calls could not be stopped, so the campaign was not deleted. ${error.message}`, 502);
  }
  await setCallState(campaign.id, "stopped");
}

/** Takes leads out of the call queue before their rows are removed from the campaign. */
async function removeLeads(campaign, campaignLeadIds) {
  if (!campaign.call_campaign_id || !campaignLeadIds.length) return;
  const { rows } = await db.query(
    `SELECT DISTINCT remote_lead_id AS id FROM campaign_calls WHERE campaign_lead_id = ANY($1::int[]) AND remote_lead_id IS NOT NULL`,
    [campaignLeadIds]
  );
  for (const batch of chunks(rows.map((r) => r.id), ADD_BATCH)) {
    await call(campaign.workspace_id, "POST", `/partner/campaigns/${campaign.call_campaign_id}/leads/remove`, { lead_ids: batch });
  }
}

// ---- sync ----

const sync = (campaign) => withCampaignLock(campaign.id, () => pull(campaign));

/** Copies CloseVybe's state for a campaign. Callers hold the campaign lock, so a list cannot be older than a launch. */
async function pull(campaign) {
  const data = await call(campaign.workspace_id, "GET", `/partner/campaigns/${campaign.call_campaign_id}/calls`);
  const c = data.calls;
  if (c.length) {
    await db.query(
      `UPDATE campaign_calls cc SET status = t.status, attempts = t.attempts, skipped_reason = t.skipped_reason, conversation_id = t.conversation_id,
         outcome = left(t.outcome, 200), duration_seconds = t.duration_seconds, summary = t.summary, has_recording = t.has_recording,
         called_at = t.called_at, next_attempt_at = t.next_attempt_at, updated_at = NOW()
       FROM unnest($2::int[], $3::text[], $4::int[], $5::text[], $6::int[], $7::text[], $8::int[], $9::text[], $10::boolean[], $11::timestamptz[], $12::timestamptz[])
         AS t(lead_id, status, attempts, skipped_reason, conversation_id, outcome, duration_seconds, summary, has_recording, called_at, next_attempt_at)
       WHERE cc.campaign_id = $1 AND cc.remote_lead_id = t.lead_id AND cc.skipped_reason IS DISTINCT FROM 'Same number as another lead'`,
      [campaign.id, c.map((x) => x.lead_id), c.map((x) => x.status), c.map((x) => x.attempts), c.map((x) => x.skipped_reason), c.map((x) => x.conversation_id),
        c.map((x) => x.outcome), c.map((x) => x.duration_seconds), c.map((x) => x.summary), c.map((x) => x.has_recording), c.map((x) => x.called_at), c.map((x) => x.next_attempt_at)]
    );
  }
  // CloseVybe leaves out people who are still waiting to be called in another of this workspace's campaigns.
  await db.query(
    `UPDATE campaign_calls SET status = 'skipped', skipped_reason = 'Already waiting in another campaign', updated_at = NOW()
     WHERE campaign_id = $1 AND status = 'queued' AND NOT (remote_lead_id = ANY($2::int[]))`,
    [campaign.id, c.map((x) => x.lead_id)]
  );
  // CloseVybe calls a stopped campaign "completed"; keep the more exact word once we have it.
  const { rows } = await db.query(`SELECT call_status FROM campaigns WHERE id = $1`, [campaign.id]);
  const next = data.status === "completed" && rows[0]?.call_status === "stopped" ? "stopped" : data.status;
  await setCallState(campaign.id, next, data.last_error);
  await db.query(`UPDATE campaigns SET call_synced_at = NOW() WHERE id = $1`, [campaign.id]);
}

/** Stops further calls to people who have opted out of the workspace's email since their call was queued. */
async function applyOptOuts({ workspaceId = null, email = null } = {}) {
  const { rows } = await db.query(
    `SELECT cc.campaign_lead_id AS id, cc.workspace_id, cc.phone
     FROM campaign_calls cc
     JOIN campaign_leads cl ON cl.id = cc.campaign_lead_id
     JOIN suppressions s ON s.workspace_id = cc.workspace_id AND s.email = cl.email AND s.reason = ANY($1::text[])
     WHERE cc.phone IS NOT NULL AND cc.skipped_reason IS DISTINCT FROM 'Opted out'
       AND (cc.status IN ('pending', 'queued') OR cc.next_attempt_at IS NOT NULL)
       AND ($2::int IS NULL OR cc.workspace_id = $2) AND ($3::text IS NULL OR cl.email = $3)
     LIMIT 5000`,
    [OPT_OUT_REASONS, workspaceId, email]
  );
  const byWorkspace = new Map();
  for (const row of rows) byWorkspace.set(row.workspace_id, [...(byWorkspace.get(row.workspace_id) || []), row]);
  for (const [ws, list] of byWorkspace) {
    await call(ws, "POST", "/partner/do-not-call", { phones: Array.from(new Set(list.map((r) => r.phone))) });
    await db.query(`UPDATE campaign_calls SET status = 'skipped', skipped_reason = 'Opted out', next_attempt_at = NULL, updated_at = NOW() WHERE campaign_lead_id = ANY($1::int[])`, [list.map((r) => r.id)]);
  }
}

let ticking = false;
async function syncTick() {
  if (!client.isConfigured() || ticking) return;
  ticking = true;
  try {
    await applyOptOuts().catch((error) => console.error("Call opt-out sync failed:", error.message));
    const { rows } = await db.query(
      `SELECT c.* FROM campaigns c
       WHERE c.call_enabled AND c.is_deleted = FALSE AND c.call_campaign_id IS NOT NULL
         AND (c.call_status IN ('live', 'scheduled', 'paused') OR EXISTS (SELECT 1 FROM campaign_calls cc WHERE cc.campaign_id = c.id AND cc.status = 'calling'))
       ORDER BY c.call_synced_at ASC NULLS FIRST LIMIT 50`
    );
    for (const campaign of rows) {
      await sync(campaign).catch(async (error) => {
        console.error(`Call sync failed for campaign ${campaign.id}:`, error.message);
        await db.query(`UPDATE campaigns SET call_synced_at = NOW() WHERE id = $1`, [campaign.id]);
      });
    }
  } finally {
    ticking = false;
  }
}

/** CloseVybe's webhook only says something changed; the state itself is fetched with our own key. */
async function handleWebhook(webhookKey, rawBody, signature) {
  const { rows } = await db.query(`SELECT workspace_id, webhook_secret_encrypted FROM workspace_calling WHERE webhook_key = $1`, [String(webhookKey)]);
  if (!rows[0]?.webhook_secret_encrypted || !rawBody) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", decryptSecret(rows[0].webhook_secret_encrypted)).update(rawBody).digest("hex"));
  const given = Buffer.from(String(signature || ""));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return false;
  const remoteId = Number(JSON.parse(rawBody.toString("utf8"))?.data?.campaign_id);
  if (Number.isInteger(remoteId) && remoteId > 0) {
    const campaign = (await db.query(`SELECT * FROM campaigns WHERE workspace_id = $1 AND call_campaign_id = $2 AND is_deleted = FALSE`, [rows[0].workspace_id, remoteId])).rows[0];
    if (campaign) sync(campaign).catch((error) => console.error(`Call sync failed for campaign ${campaign.id}:`, error.message));
  }
  return true;
}

// ---- the calling page ----

/** Call totals and every campaign of the workspace with its calling state. Reads only this database. */
async function overview(workspaceId) {
  const { rows: campaigns } = await db.query(
    `SELECT c.id, c.name, c.email_enabled, c.status, c.call_enabled, c.call_status, c.call_error, c.call_agent_id, c.call_schedule,
       (SELECT COUNT(*)::int FROM campaign_leads cl WHERE cl.campaign_id = c.id) AS leads,
       (SELECT COUNT(*)::int FROM campaign_leads cl WHERE cl.campaign_id = c.id AND COALESCE(cl.phone, '') <> '') AS leads_with_phone,
       (SELECT COUNT(*)::int FROM campaign_calls cc WHERE cc.campaign_id = c.id AND cc.status = 'answered') AS answered,
       (SELECT COUNT(*)::int FROM campaign_calls cc WHERE cc.campaign_id = c.id AND cc.attempts > 0) AS called
     FROM campaigns c
     WHERE c.workspace_id = $1 AND c.is_deleted = FALSE AND c.is_warmup = FALSE
     ORDER BY c.created_at DESC LIMIT 200`,
    [workspaceId]
  );
  const { rows } = await db.query(
    `SELECT COALESCE(SUM(cc.attempts), 0)::int AS calls,
       COUNT(*) FILTER (WHERE cc.attempts > 0)::int AS reached,
       COUNT(*) FILTER (WHERE cc.status = 'answered')::int AS answered,
       COUNT(*) FILTER (WHERE cc.status = 'no_answer')::int AS no_answer,
       COUNT(*) FILTER (WHERE cc.status IN ('pending', 'queued', 'calling'))::int AS waiting,
       COALESCE(SUM(cc.duration_seconds), 0)::int AS seconds
     FROM campaign_calls cc JOIN campaigns c ON c.id = cc.campaign_id
     WHERE cc.workspace_id = $1 AND c.is_deleted = FALSE`,
    [workspaceId]
  );
  const t = rows[0];
  return {
    totals: { calls: t.calls, leadsCalled: t.reached, answered: t.answered, noAnswer: t.no_answer, waiting: t.waiting, seconds: t.seconds },
    campaigns: campaigns.map((c) => ({
      id: c.id, name: c.name, email: c.email_enabled, status: c.status,
      callEnabled: c.call_enabled, callStatus: c.call_status, callError: c.call_error, agentId: c.call_agent_id, schedule: c.call_schedule,
      leads: c.leads, leadsWithPhone: c.leads_with_phone, called: c.called, answered: c.answered,
    })),
  };
}

/** Chooses the agent and hours for a campaign's calls, turning calls on for a campaign that had none. */
async function saveCampaignCalling(campaignId, workspaceId, input = {}) {
  const { agentId, schedule } = parseCallSettings(input);
  const id = Number(campaignId);
  const campaign = Number.isInteger(id) && id > 0
    ? (await db.query(`SELECT * FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE AND is_warmup = FALSE`, [id, workspaceId])).rows[0]
    : null;
  if (!campaign) throw bad("Campaign not found.", 404);
  if (campaign.call_status === "stopped") throw bad("Calls for this campaign were stopped and cannot be restarted.");
  if (!(await listAgents(workspaceId)).some((a) => a.id === agentId)) throw bad("That agent cannot be used for calls.");

  if (campaign.call_campaign_id) {
    await withCampaignLock(campaign.id, async () => {
      await call(workspaceId, "PATCH", `/partner/campaigns/${campaign.call_campaign_id}`, { agent_id: agentId, schedule });
      await db.query(`UPDATE campaigns SET call_agent_id = $2, call_schedule = $3, updated_at = NOW() WHERE id = $1`, [campaign.id, agentId, JSON.stringify(schedule)]);
    });
    return overview(workspaceId);
  }

  const { rows: phones } = await db.query(`SELECT phone FROM campaign_leads WHERE campaign_id = $1 AND COALESCE(phone, '') <> ''`, [campaign.id]);
  if (!phones.some((r) => normalizePhone(r.phone))) throw bad("None of this campaign's leads has a usable phone number.");
  const { blockedReason } = await status(workspaceId);
  if (blockedReason) throw bad(blockedReason);
  await db.query(
    `UPDATE campaigns SET call_enabled = TRUE, call_agent_id = $2, call_schedule = $3, call_status = 'pending', call_error = NULL, updated_at = NOW() WHERE id = $1`,
    [campaign.id, agentId, JSON.stringify(schedule)]
  );
  const error = await tryDispatch(campaign.id, workspaceId);
  if (error) throw bad(`Calls could not start: ${error}`, 502);
  return overview(workspaceId);
}

// ---- reading ----

async function summary(campaignId, workspaceId) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const { rows } = await db.query(
    `SELECT COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE cc.status IN ('pending', 'queued'))::int AS queued,
       COUNT(*) FILTER (WHERE cc.status = 'calling')::int AS calling,
       COUNT(*) FILTER (WHERE cc.status = 'answered')::int AS answered,
       COUNT(*) FILTER (WHERE cc.status = 'no_answer')::int AS no_answer,
       COUNT(*) FILTER (WHERE cc.status = 'skipped')::int AS skipped,
       COALESCE(SUM(cc.duration_seconds), 0)::int AS seconds
     FROM campaign_calls cc WHERE cc.campaign_id = $1`,
    [campaign.id]
  );
  const s = rows[0];
  return {
    status: campaign.call_status,
    error: campaign.call_error,
    agentId: campaign.call_agent_id,
    schedule: campaign.call_schedule,
    syncedAt: campaign.call_synced_at,
    progress: { total: s.total, queued: s.queued, calling: s.calling, answered: s.answered, noAnswer: s.no_answer, skipped: s.skipped, totalSeconds: s.seconds },
  };
}

async function listCalls(campaignId, workspaceId, { page = 1, limit = 25, status: filter = "" } = {}) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
  const limitNum = Math.min(Math.max(Number.parseInt(limit, 10) || 25, 1), 200);
  const params = [campaign.id];
  let where = "cc.campaign_id = $1";
  if (["pending", "queued", "calling", "answered", "no_answer", "skipped"].includes(filter)) {
    params.push(filter);
    where += ` AND cc.status = $2`;
  }
  const [items, total] = await Promise.all([
    db.query(
      `SELECT cc.*, cl.email, cl.full_name, cl.company FROM campaign_calls cc JOIN campaign_leads cl ON cl.id = cc.campaign_lead_id
       WHERE ${where} ORDER BY cc.called_at DESC NULLS LAST, cc.campaign_lead_id LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limitNum, (pageNum - 1) * limitNum]
    ),
    db.query(`SELECT COUNT(*)::int AS count FROM campaign_calls cc WHERE ${where}`, params),
  ]);
  return {
    items: items.rows.map((r) => ({
      id: r.campaign_lead_id, email: r.email, fullName: r.full_name || "", company: r.company || "", phone: r.phone || "",
      status: r.status, skippedReason: r.skipped_reason, attempts: r.attempts, outcome: r.outcome, durationSeconds: r.duration_seconds,
      summary: r.summary, hasConversation: Boolean(r.conversation_id), hasRecording: r.has_recording, calledAt: r.called_at, nextAttemptAt: r.next_attempt_at,
    })),
    page: pageNum,
    limit: limitNum,
    total: total.rows[0].count,
    totalPages: Math.max(1, Math.ceil(total.rows[0].count / limitNum)),
  };
}

/** The row for one lead's call, only if it belongs to the caller's workspace and has a call to show. */
async function conversationRow(campaignId, workspaceId, campaignLeadId) {
  const campaign = await loadCampaign(campaignId, workspaceId);
  const id = Number(campaignLeadId);
  const row = Number.isInteger(id) && id > 0
    ? (await db.query(`SELECT conversation_id, has_recording FROM campaign_calls WHERE campaign_lead_id = $1 AND campaign_id = $2`, [id, campaign.id])).rows[0]
    : null;
  if (!row?.conversation_id) throw bad("There is no call to show for this lead yet.", 404);
  return row;
}

async function callDetail(campaignId, workspaceId, campaignLeadId) {
  const row = await conversationRow(campaignId, workspaceId, campaignLeadId);
  const c = await call(workspaceId, "GET", `/conversations/${row.conversation_id}`);
  return {
    outcome: c.outcome, durationSeconds: c.duration_seconds, startedAt: c.started_at, summary: c.summary, nextSteps: c.next_steps,
    transcript: (c.transcript || []).map((line) => ({ at: line.at, who: line.who, text: line.text })),
    hasRecording: row.has_recording,
  };
}

async function recording(campaignId, workspaceId, campaignLeadId) {
  const row = await conversationRow(campaignId, workspaceId, campaignLeadId);
  return call(workspaceId, "GET", `/conversations/${row.conversation_id}/recording`);
}

module.exports = {
  isConfigured: client.isConfigured,
  status, addPhone, removePhone, listAgents, createAgent, updateAgent, overview, saveCampaignCalling,
  parseCallSettings, dispatch, tryDispatch, act, stopForDelete, removeLeads,
  sync, syncTick, applyOptOuts, handleWebhook, summary, listCalls, callDetail, recording,
};
