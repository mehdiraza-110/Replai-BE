const db = require("../config/db.config");
const { parseLeadsFile } = require("./leadFileParser");
const suppressionService = require("./suppression.service");
const leadLibraryService = require("./leadLibrary.service");
const calling = require("./calling/calling.service");
const linkedin = require("./linkedin/linkedin.service");
const { refreshCampaignStatus } = require("./channelStatus");

const { withOptOutFooter, stripOptOutFooter } = require("../utils/optOutFooter.util");

// campaign_leads column widths. One over-long value in an uploaded file must not fail the whole insert, so it is cut to
// fit (raw_data keeps the original row).
const fit = (value, max) => (value ? String(value).slice(0, max) : null);
function leadColumns(lead) {
  return {
    fullName: fit(lead.fullName, 220),
    firstName: fit(lead.firstName, 120),
    lastName: fit(lead.lastName, 120),
    company: fit(lead.company, 220),
    role: fit(lead.role, 180),
    phone: fit(lead.phone, 60),
    raw: lead.raw || {},
  };
}

class CampaignService {
  async listCampaigns({ page = 1, limit = 10, search = "", workspaceId } = {}) {
    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(Math.max(Number.parseInt(limit, 10) || 10, 1), 100);
    const offset = (pageNum - 1) * limitNum;

    // The system warm-up lane is an internal pool, not a customer campaign: never listed here.
    const conditions = ["is_deleted = FALSE", "is_warmup = FALSE", "workspace_id = $1"];
    const params = [workspaceId];

    const searchTerm = String(search || "").trim();
    if (searchTerm) {
      params.push(`%${searchTerm}%`);
      conditions.push(`name ILIKE $${params.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const [itemsResult, totalResult] = await Promise.all([
      db.query(
        `SELECT
           c.id, c.name, c.status, c.started_at, c.sent_today, c.sent_total, c.reply_count, c.email_enabled, c.call_enabled, c.call_status, c.linkedin_enabled, c.linkedin_status,
           CASE WHEN c.mailbox_mode = 'all' THEN (SELECT COUNT(*)::int FROM mailboxes WHERE is_deleted = FALSE AND workspace_id = c.workspace_id)
                ELSE COALESCE(array_length(c.mailbox_ids, 1), 0) END AS mailbox_count,
           CASE WHEN c.sent_total > 0 THEN ROUND((c.reply_count::numeric / c.sent_total) * 100, 1) ELSE 0 END AS reply_rate,
           CASE WHEN c.sent_total > 0 THEN ROUND((c.bounce_count::numeric / c.sent_total) * 100, 1) ELSE 0 END AS bounce_rate,
           (SELECT COUNT(*)::int FROM campaign_leads cl WHERE cl.campaign_id = c.id AND cl.workspace_id = c.workspace_id) AS leads_count,
           (SELECT COUNT(*)::int FROM campaign_leads cl WHERE cl.campaign_id = c.id AND cl.workspace_id = c.workspace_id AND cl.status != 'Pending') AS contacted_count,
           (SELECT COUNT(*)::int FROM campaign_followups cf WHERE cf.campaign_id = c.id AND cf.workspace_id = c.workspace_id) AS followup_count
         FROM campaigns c
         ${whereClause}
         ORDER BY c.created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limitNum, offset]
      ),
      db.query(`SELECT COUNT(*)::int AS count FROM campaigns ${whereClause}`, params),
    ]);

    const total = totalResult.rows[0]?.count || 0;

    return {
      items: itemsResult.rows.map(mapCampaignSummaryRow),
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    };
  }

  /** Soft delete: stops sending, keeps leads/messages/history. Role checks live in the controller. */
  async deleteCampaign(campaignId, { workspaceId, userId = null } = {}) {
    const id = Number(campaignId);
    const notFound = () => Object.assign(new Error("Campaign not found"), { statusCode: 404, code: "CAMPAIGN_NOT_FOUND" });
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const { rows } = await db.query(
      `SELECT id, name, is_warmup, workspace_id, call_campaign_id, call_status FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE`,
      [id, workspaceId]
    );
    const campaign = rows[0];
    if (!campaign) throw notFound();
    if (campaign.is_warmup) {
      throw Object.assign(new Error("The warm-up lane is managed automatically and can't be deleted."), { statusCode: 400, code: "CAMPAIGN_WARMUP_PROTECTED" });
    }
    await calling.stopForDelete(campaign);
    const { rowCount } = await db.query(
      `UPDATE campaigns SET is_deleted = TRUE, status = 'Paused', updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE AND is_warmup = FALSE`,
      [id, workspaceId]
    );
    if (!rowCount) throw notFound();
    await require("./eventLog.service").record({
      eventType: "campaign.deleted",
      source: "campaigns",
      status: "Success",
      appWorkspaceId: workspaceId,
      campaignId: String(campaign.id),
      campaignName: campaign.name,
      createdBy: userId,
      metadata: { campaignId: campaign.id, name: campaign.name },
    });
    return { id: campaign.id, name: campaign.name };
  }

  async createCampaign({
    name,
    objective,
    subject,
    body,
    leads,
    leadSource,
    saveToLibrary,
    followUps,
    mailboxMode,
    mailboxIds,
    dailyLimitOverride,
    sendingDays,
    windowStart,
    windowEnd,
    timezone,
    aiAgentId,
    humanReviewRequired,
    launch,
    createdBy,
    workspaceId,
    channels,
    call,
    linkedin: linkedinInput,
  }) {
    const trimmedName = String(name || "").trim();
    if (!trimmedName) {
      throw Object.assign(new Error("Campaign name is required"), { statusCode: 400 });
    }
    // Callers that send no `channels` get an email campaign, as before.
    const emailEnabled = channels?.email !== false;
    const callEnabled = channels?.call === true;
    const linkedinEnabled = channels?.linkedin === true;
    if (!emailEnabled && !callEnabled && !linkedinEnabled) {
      throw Object.assign(new Error("Choose at least one channel: email, calls or LinkedIn"), { statusCode: 400 });
    }
    const callSettings = callEnabled ? calling.parseCallSettings(call) : null;
    const linkedinSettings = linkedinEnabled ? linkedin.parseSettings(linkedinInput) : null;
    // LinkedIn can find its own people; then a campaign with no other channel needs no uploaded leads.
    const leadsOptional = !emailEnabled && !callEnabled && Boolean(linkedinSettings?.search);
    // Campaigns run from the creator's own LinkedIn account.
    const linkedinAccount = linkedinEnabled ? await linkedin.requireAccount(workspaceId, createdBy) : null;
    const trimmedSubject = emailEnabled ? String(subject || "").trim() : "";
    if (emailEnabled && !trimmedSubject) {
      throw Object.assign(new Error("Subject line is required"), { statusCode: 400 });
    }
    if (emailEnabled && (!body || !String(body).trim())) {
      throw Object.assign(new Error("Email body is required"), { statusCode: 400 });
    }

    const normalizedLeads = [];
    const seenEmails = new Set();
    for (const lead of Array.isArray(leads) ? leads : []) {
      const isPlainString = typeof lead === "string";
      const email = String(isPlainString ? lead : lead?.email || "").trim().toLowerCase();
      if (!email || email.length > 350 || seenEmails.has(email)) continue;
      seenEmails.add(email);
      normalizedLeads.push({ email, ...leadColumns(isPlainString ? {} : lead) });
    }
    // Leads can come from an upload (`leads`), from the lead library (`leadSource`: whole lists and/or picked leads), or both.
    const libraryListIds = Array.isArray(leadSource?.listIds) ? leadSource.listIds : [];
    const libraryContacts = leadSource?.contacts || null;
    const hasLibrarySource = libraryListIds.length > 0 || Boolean(libraryContacts && ((Array.isArray(libraryContacts.ids) && libraryContacts.ids.length) || libraryContacts.filter));
    if (normalizedLeads.length === 0 && !hasLibrarySource && !leadsOptional) {
      throw Object.assign(new Error("At least one lead email is required"), { statusCode: 400 });
    }

    // Drop anyone who has unsubscribed, complained, hard-bounced, or been manually
    // suppressed — even if they were re-uploaded in this list. See PlusVibe-Plan.md 12A.3.
    const suppressedEmails = await suppressionService.filterSuppressed(normalizedLeads.map((lead) => lead.email), workspaceId);
    const suppressedCount = suppressedEmails.size;
    const sendableLeads = normalizedLeads.filter((lead) => !suppressedEmails.has(lead.email));
    if (normalizedLeads.length > 0 && sendableLeads.length === 0 && !hasLibrarySource) {
      throw Object.assign(new Error("All provided leads are on the suppression list (unsubscribed, complained, or bounced)"), { statusCode: 400 });
    }

    const mode = emailEnabled && mailboxMode === "specific" ? "specific" : "all";
    const parsedMailboxIds = mode === "specific"
      ? Array.from(new Set((Array.isArray(mailboxIds) ? mailboxIds : []).map((id) => Number(id)).filter((id) => Number.isFinite(id))))
      : [];
    if (mode === "specific" && parsedMailboxIds.length === 0) {
      throw Object.assign(new Error("Select at least one sending mailbox"), { statusCode: 400 });
    }

    // Every mailbox / AI agent a campaign references must belong to the caller's workspace.
    if (mode === "specific") {
      const { rows: ownedMailboxes } = await db.query(
        `SELECT id FROM mailboxes WHERE id = ANY($1::bigint[]) AND workspace_id = $2 AND is_deleted = FALSE`,
        [parsedMailboxIds, workspaceId]
      );
      if (ownedMailboxes.length !== parsedMailboxIds.length) {
        throw Object.assign(new Error("One or more selected mailboxes were not found"), { statusCode: 404 });
      }
    }
    if (aiAgentId) {
      const { rows: ownedAgents } = await db.query(`SELECT id FROM ai_agents WHERE id = $1 AND workspace_id = $2`, [aiAgentId, workspaceId]);
      if (!ownedAgents[0]) {
        throw Object.assign(new Error("The selected AI agent was not found"), { statusCode: 404 });
      }
    }

    const client = await db.getClient();
    try {
      await client.query("BEGIN");

      const { rows } = await client.query(
        `INSERT INTO campaigns (
           name, objective, subject, body, mailbox_mode, mailbox_ids, daily_limit_override,
           sending_days, window_start, window_end, timezone, ai_agent_id, human_review_required,
           status, started_at, created_by, workspace_id, updated_at,
           email_enabled, call_enabled, call_agent_id, call_schedule, call_status,
           linkedin_enabled, linkedin_account_id, linkedin_settings, linkedin_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$16,NOW(),$14,$15,NOW(),$17,$18,$19,$20,$21,$22,$23,$24,$25)
         RETURNING id, workspace_id, name, status, started_at, sent_today, sent_total, reply_count, bounce_count, mailbox_mode, mailbox_ids`,
        [
          trimmedName,
          objective || null,
          trimmedSubject,
          emailEnabled ? body : "",
          mode,
          parsedMailboxIds,
          Number.isFinite(Number(dailyLimitOverride)) && Number(dailyLimitOverride) > 0 ? Math.floor(Number(dailyLimitOverride)) : null,
          JSON.stringify(Array.isArray(sendingDays) ? sendingDays : []),
          windowStart || "09:00",
          windowEnd || "17:00",
          timezone || "UTC",
          aiAgentId || null,
          humanReviewRequired !== false,
          createdBy || null,
          workspaceId,
          // `launch: false` creates the campaign paused, so it can be reviewed before anything is sent.
          launch === false ? "Paused" : "Active",
          emailEnabled,
          callEnabled,
          callSettings?.agentId || null,
          callSettings ? JSON.stringify(callSettings.schedule) : null,
          callEnabled ? "pending" : null,
          linkedinEnabled,
          linkedinAccount?.id || null,
          linkedinSettings ? JSON.stringify(linkedinSettings) : null,
          linkedinEnabled ? (launch === false ? "pending" : "live") : null,
        ]
      );
      const campaign = rows[0];

      if (sendableLeads.length > 0) {
        await client.query(
          `INSERT INTO campaign_leads (campaign_id, workspace_id, email, full_name, first_name, last_name, company, role, phone, raw_data)
           SELECT $1, $10::int, * FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::jsonb[]
           )`,
          [
            campaign.id,
            sendableLeads.map((lead) => lead.email),
            sendableLeads.map((lead) => lead.fullName),
            sendableLeads.map((lead) => lead.firstName),
            sendableLeads.map((lead) => lead.lastName),
            sendableLeads.map((lead) => lead.company),
            sendableLeads.map((lead) => lead.role),
            sendableLeads.map((lead) => lead.phone),
            sendableLeads.map((lead) => JSON.stringify(lead.raw || {})),
            campaign.workspace_id,
          ]
        );
      }

      if (hasLibrarySource) {
        await leadLibraryService.copyIntoCampaign(client, {
          campaignId: campaign.id,
          workspaceId: campaign.workspace_id,
          listIds: libraryListIds,
          contacts: libraryContacts,
        });
      }

      const queuedLeads = (await client.query(`SELECT COUNT(*)::int AS count FROM campaign_leads WHERE campaign_id = $1`, [campaign.id])).rows[0].count;
      if (queuedLeads === 0 && !leadsOptional) {
        throw Object.assign(new Error("All provided leads are on the suppression list (unsubscribed, complained, or bounced), or the selected lists are empty"), { statusCode: 400 });
      }

      let savedToList = null;
      if (saveToLibrary && normalizedLeads.length > 0) {
        savedToList = await leadLibraryService.saveToLibrary(client, {
          listId: saveToLibrary.listId || null,
          newListName: saveToLibrary.newListName,
          leads: normalizedLeads,
          workspaceId: campaign.workspace_id,
          userId: createdBy || null,
        });
      }

      const followUpList = emailEnabled && Array.isArray(followUps) ? followUps : [];
      for (let index = 0; index < followUpList.length; index += 1) {
        const followUp = followUpList[index];
        if (!followUp?.body || !String(followUp.body).trim()) continue;
        await client.query(
          `INSERT INTO campaign_followups (campaign_id, workspace_id, step_order, delay_days, body)
           VALUES ($1, $2, $3, $4, $5)`,
          [campaign.id, campaign.workspace_id, index + 1, Number(followUp.delayDays) > 0 ? Math.floor(Number(followUp.delayDays)) : 3, followUp.body]
        );
      }

      await client.query("COMMIT");

      // After the commit: a calling problem leaves a saved campaign with `callError`, to retry from its Calls tab.
      const callError = callEnabled && launch !== false ? await calling.tryDispatch(campaign.id, campaign.workspace_id) : null;

      if (linkedinEnabled) await refreshCampaignStatus(campaign.id);

      const mailboxCount = mode === "all"
        ? (await db.query(`SELECT COUNT(*)::int AS count FROM mailboxes WHERE is_deleted = FALSE AND workspace_id = $1`, [campaign.workspace_id])).rows[0].count
        : parsedMailboxIds.length;
      const followupCount = followUpList.filter((followUp) => followUp?.body && String(followUp.body).trim()).length;

      return {
        ...mapCampaignSummaryRow({
          id: campaign.id,
          name: campaign.name,
          status: campaign.status,
          started_at: campaign.started_at,
          sent_today: campaign.sent_today,
          sent_total: campaign.sent_total,
          reply_count: 0,
          mailbox_count: mailboxCount,
          reply_rate: 0,
          bounce_rate: 0,
          leads_count: queuedLeads,
          contacted_count: 0,
          followup_count: followupCount,
        }),
        emailEnabled,
        callEnabled,
        callError,
        linkedinEnabled,
        suppressedCount,
        savedToList,
      };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /** Everything the edit screen needs: settings, follow-up steps, and how many leads are in each state. */
  async getCampaign(campaignId, { workspaceId }) {
    const campaign = await this.requireEditable(campaignId, workspaceId);
    const [followUps, counts] = await Promise.all([
      db.query(`SELECT step_order, delay_days, body FROM campaign_followups WHERE campaign_id = $1 ORDER BY step_order`, [campaign.id]),
      db.query(`SELECT status, COUNT(*)::int AS count FROM campaign_leads WHERE campaign_id = $1 GROUP BY status`, [campaign.id]),
    ]);
    const leadCounts = { total: 0, Pending: 0, Sent: 0, Replied: 0, Bounced: 0, Suppressed: 0, Failed: 0 };
    for (const row of counts.rows) {
      leadCounts[row.status] = row.count;
      leadCounts.total += row.count;
    }
    return {
      id: campaign.id,
      name: campaign.name,
      objective: campaign.objective || "",
      status: campaign.status,
      emailEnabled: campaign.email_enabled,
      callEnabled: campaign.call_enabled,
      callStatus: campaign.call_status,
      linkedinEnabled: campaign.linkedin_enabled,
      linkedinStatus: campaign.linkedin_status,
      subject: campaign.subject,
      body: stripOptOutFooter(campaign.body),
      followUps: followUps.rows.map((row) => ({ delayDays: row.delay_days, body: stripOptOutFooter(row.body) })),
      mailboxMode: campaign.mailbox_mode,
      mailboxIds: campaign.mailbox_ids || [],
      dailyLimitOverride: campaign.daily_limit_override,
      sendingDays: Array.isArray(campaign.sending_days) ? campaign.sending_days : [],
      windowStart: campaign.window_start,
      windowEnd: campaign.window_end,
      timezone: campaign.timezone,
      aiAgentId: campaign.ai_agent_id,
      humanReviewRequired: campaign.human_review_required,
      ghl: campaign.ghl_location_id && campaign.ghl_pipeline_id && campaign.ghl_stage_id
        ? { locationId: campaign.ghl_location_id, locationName: campaign.ghl_location_name, pipelineId: campaign.ghl_pipeline_id, pipelineName: campaign.ghl_pipeline_name, stageId: campaign.ghl_stage_id, stageName: campaign.ghl_stage_name }
        : null,
      sentTotal: campaign.sent_total,
      leadCounts,
    };
  }

  async requireEditable(campaignId, workspaceId) {
    const id = Number(campaignId);
    const notFound = () => Object.assign(new Error("Campaign not found"), { statusCode: 404, code: "CAMPAIGN_NOT_FOUND" });
    if (!Number.isInteger(id) || id <= 0) throw notFound();
    const { rows } = await db.query(
      `SELECT * FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE AND is_warmup = FALSE`,
      [id, workspaceId]
    );
    if (!rows[0]) throw notFound();
    return rows[0];
  }

  /**
   * Edits a campaign. Only fields present in `changes` are touched. The send engine re-reads the campaign every tick, so
   * changes apply to the next send cycle; emails already sent are never altered. Follow-up steps are matched by position so
   * leads already part-way through the sequence keep their place.
   */
  async updateCampaign(campaignId, changes, { workspaceId, userId = null } = {}) {
    const campaign = await this.requireEditable(campaignId, workspaceId);
    const bad = (message) => Object.assign(new Error(message), { statusCode: 400, code: "CAMPAIGN_INVALID" });
    const has = (key) => Object.prototype.hasOwnProperty.call(changes, key);
    const sets = [];
    const values = [];
    const set = (column, value) => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };

    if (has("name")) {
      const name = String(changes.name || "").trim();
      if (!name) throw bad("Campaign name is required");
      set("name", name);
    }
    if (has("objective")) set("objective", String(changes.objective || "").trim() || null);
    if (has("subject")) {
      const subject = String(changes.subject || "").trim();
      if (!subject) throw bad("Subject line is required");
      set("subject", subject);
    }
    if (has("body")) {
      if (!String(changes.body || "").trim()) throw bad("Email body is required");
      set("body", changes.body);
    }
    if (has("status")) {
      if (!["Active", "Paused"].includes(changes.status)) throw bad("Status must be Active or Paused");
      if (campaign.email_enabled) set("status", changes.status);
      else {
        // Without email, pausing or resuming the campaign means doing it to every other channel.
        const pause = changes.status === "Paused";
        if (campaign.call_enabled && (pause ? campaign.call_status === "live" : ["pending", "error", "paused"].includes(campaign.call_status))) {
          await calling.act(campaign.id, workspaceId, pause ? "pause" : campaign.call_campaign_id ? "resume" : "start");
        }
        if (campaign.linkedin_enabled && (pause ? campaign.linkedin_status === "live" : ["pending", "paused"].includes(campaign.linkedin_status))) {
          await linkedin.act(campaign.id, workspaceId, pause ? "pause" : campaign.linkedin_status === "pending" ? "start" : "resume");
        }
      }
    }
    if (has("mailboxMode") || has("mailboxIds")) {
      const mode = (has("mailboxMode") ? changes.mailboxMode : campaign.mailbox_mode) === "specific" ? "specific" : "all";
      const ids = mode === "specific"
        ? Array.from(new Set((has("mailboxIds") ? changes.mailboxIds : campaign.mailbox_ids || []).map(Number).filter(Number.isFinite)))
        : [];
      if (mode === "specific") {
        if (ids.length === 0) throw bad("Select at least one sending mailbox");
        const { rows } = await db.query(
          `SELECT id FROM mailboxes WHERE id = ANY($1::bigint[]) AND workspace_id = $2 AND is_deleted = FALSE`,
          [ids, workspaceId]
        );
        if (rows.length !== ids.length) throw Object.assign(new Error("One or more selected mailboxes were not found"), { statusCode: 404 });
      }
      set("mailbox_mode", mode);
      set("mailbox_ids", ids);
    }
    if (has("dailyLimitOverride")) {
      const limit = Number(changes.dailyLimitOverride);
      set("daily_limit_override", Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : null);
    }
    if (has("sendingDays")) set("sending_days", JSON.stringify(Array.isArray(changes.sendingDays) ? changes.sendingDays : []));
    if (has("windowStart")) set("window_start", changes.windowStart || "09:00");
    if (has("windowEnd")) set("window_end", changes.windowEnd || "17:00");
    if (has("timezone")) set("timezone", changes.timezone || "UTC");
    if (has("humanReviewRequired")) set("human_review_required", changes.humanReviewRequired !== false);
    if (has("aiAgentId")) {
      if (changes.aiAgentId) {
        const { rows } = await db.query(`SELECT id FROM ai_agents WHERE id = $1 AND workspace_id = $2`, [changes.aiAgentId, workspaceId]);
        if (!rows[0]) throw Object.assign(new Error("The selected AI agent was not found"), { statusCode: 404 });
      }
      set("ai_agent_id", changes.aiAgentId || null);
    }

    // GoHighLevel destination for this campaign's positive leads: { locationId, pipelineId, stageId }, or null to clear.
    // Checked against this workspace's selected sub-accounts and the real pipelines before anything is saved.
    if (has("ghl")) {
      const columns = ["ghl_location_id", "ghl_location_name", "ghl_pipeline_id", "ghl_pipeline_name", "ghl_stage_id", "ghl_stage_name"];
      if (changes.ghl) {
        const m = await require("./ghl.service").resolveCampaignMapping(workspaceId, changes.ghl);
        [m.locationId, m.locationName, m.pipelineId, m.pipelineName, m.stageId, m.stageName].forEach((value, i) => set(columns[i], value));
      } else {
        columns.forEach((column) => set(column, null));
      }
    }

    const followUps = has("followUps")
      ? (Array.isArray(changes.followUps) ? changes.followUps : []).filter((step) => step?.body && String(step.body).trim())
      : null;

    const client = await db.getClient();
    try {
      await client.query("BEGIN");
      if (sets.length) {
        values.push(campaign.id);
        await client.query(`UPDATE campaigns SET ${sets.join(", ")}, updated_at = NOW() WHERE id = $${values.length}`, values);
      }
      if (followUps) {
        for (let index = 0; index < followUps.length; index += 1) {
          const step = followUps[index];
          const delay = Number(step.delayDays) > 0 ? Math.floor(Number(step.delayDays)) : 3;
          await client.query(
            `INSERT INTO campaign_followups (campaign_id, workspace_id, step_order, delay_days, body)
             SELECT $1, $2, $3, $4, $5
             WHERE NOT EXISTS (SELECT 1 FROM campaign_followups WHERE campaign_id = $1 AND step_order = $3)`,
            [campaign.id, workspaceId, index + 1, delay, step.body]
          );
          await client.query(
            `UPDATE campaign_followups SET delay_days = $3, body = $4 WHERE campaign_id = $1 AND step_order = $2`,
            [campaign.id, index + 1, delay, step.body]
          );
        }
        await client.query(`DELETE FROM campaign_followups WHERE campaign_id = $1 AND step_order > $2`, [campaign.id, followUps.length]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }

    await require("./eventLog.service").record({
      eventType: "campaign.updated",
      source: "campaigns",
      status: "Success",
      appWorkspaceId: workspaceId,
      campaignId: String(campaign.id),
      campaignName: has("name") ? String(changes.name).trim() : campaign.name,
      createdBy: userId,
      metadata: { campaignId: campaign.id, fields: Object.keys(changes) },
    });
    return this.getCampaign(campaign.id, { workspaceId });
  }

  /** Adds leads to a running campaign from an upload and/or the lead library. Suppressed and already-queued addresses are skipped. */
  async addCampaignLeads(campaignId, { leads, leadSource }, { workspaceId }) {
    const campaign = await this.requireEditable(campaignId, workspaceId);
    const seen = new Set();
    const uploaded = [];
    for (const lead of Array.isArray(leads) ? leads : []) {
      const isPlain = typeof lead === "string";
      const email = String(isPlain ? lead : lead?.email || "").trim().toLowerCase();
      if (!email || email.length > 350 || seen.has(email)) continue;
      seen.add(email);
      uploaded.push({ email, ...leadColumns(isPlain ? {} : lead) });
    }
    const listIds = Array.isArray(leadSource?.listIds) ? leadSource.listIds : [];
    const contacts = leadSource?.contacts || null;
    const hasLibrary = listIds.length > 0 || Boolean(contacts && ((Array.isArray(contacts.ids) && contacts.ids.length) || contacts.filter));
    if (uploaded.length === 0 && !hasLibrary) {
      throw Object.assign(new Error("Choose at least one lead to add"), { statusCode: 400, code: "CAMPAIGN_LEADS_REQUIRED" });
    }

    const suppressed = await suppressionService.filterSuppressed(uploaded.map((lead) => lead.email), workspaceId);
    const sendable = uploaded.filter((lead) => !suppressed.has(lead.email));

    const client = await db.getClient();
    try {
      await client.query("BEGIN");
      let added = 0;
      if (sendable.length > 0) {
        const { rowCount } = await client.query(
          `INSERT INTO campaign_leads (campaign_id, workspace_id, email, full_name, first_name, last_name, company, role, phone, raw_data)
           SELECT $1, $10::int, t.* FROM unnest(
             $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::jsonb[]
           ) AS t(email, full_name, first_name, last_name, company, role, phone, raw_data)
           WHERE NOT EXISTS (SELECT 1 FROM campaign_leads cl WHERE cl.campaign_id = $1 AND cl.email = t.email)`,
          [
            campaign.id,
            sendable.map((lead) => lead.email),
            sendable.map((lead) => lead.fullName),
            sendable.map((lead) => lead.firstName),
            sendable.map((lead) => lead.lastName),
            sendable.map((lead) => lead.company),
            sendable.map((lead) => lead.role),
            sendable.map((lead) => lead.phone),
            sendable.map((lead) => JSON.stringify(lead.raw || {})),
            workspaceId,
          ]
        );
        added += rowCount;
      }
      if (hasLibrary) {
        added += await leadLibraryService.copyIntoCampaign(client, { campaignId: campaign.id, workspaceId, listIds, contacts });
      }
      await client.query(`UPDATE campaigns SET updated_at = NOW() WHERE id = $1`, [campaign.id]);
      await client.query("COMMIT");
      // Queue the new people on calls already launched. Before the first launch they are picked up by it.
      const callError = campaign.call_enabled && campaign.call_campaign_id && campaign.call_status !== "stopped"
        ? await calling.tryDispatch(campaign.id, workspaceId)
        : null;
      return { added, suppressed: suppressed.size, ...(callError ? { callError } : {}) };
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Removes leads that haven't been emailed yet. Leads already sent to, replied, or bounced stay, since they are the
   * campaign's history and drive follow-ups. `selection` is explicit ids, or a search filter with optional exclusions.
   */
  async removeCampaignLeads(campaignId, selection, { workspaceId }) {
    const campaign = await this.requireEditable(campaignId, workspaceId);
    const params = [campaign.id];
    const conditions = [`campaign_id = $1`, `status = 'Pending'`];
    const ids = Array.from(new Set((Array.isArray(selection?.ids) ? selection.ids : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
    if (ids.length) {
      params.push(ids);
      conditions.push(`id = ANY($${params.length}::int[])`);
    } else if (selection?.filter && typeof selection.filter === "object") {
      const term = String(selection.filter.search || "").trim();
      if (term) {
        params.push(`%${term.replace(/[\\%_]/g, (char) => `\\${char}`)}%`);
        conditions.push(`(email ILIKE $${params.length} OR full_name ILIKE $${params.length} OR company ILIKE $${params.length})`);
      }
      const excluded = Array.from(new Set((Array.isArray(selection.excludeIds) ? selection.excludeIds : []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)));
      if (excluded.length) {
        params.push(excluded);
        conditions.push(`NOT (id = ANY($${params.length}::int[]))`);
      }
    } else {
      throw Object.assign(new Error("Select at least one lead to remove"), { statusCode: 400, code: "CAMPAIGN_LEADS_REQUIRED" });
    }
    if (campaign.call_enabled) {
      // A lead who has already been called is part of the campaign's history, like one already emailed.
      conditions.push(`NOT EXISTS (SELECT 1 FROM campaign_calls cc WHERE cc.campaign_lead_id = campaign_leads.id AND (cc.attempts > 0 OR cc.status = 'calling'))`);
      const doomed = await db.query(`SELECT id FROM campaign_leads WHERE ${conditions.join(" AND ")}`, params);
      await calling.removeLeads(campaign, doomed.rows.map((r) => r.id));
    }
    const { rowCount } = await db.query(`DELETE FROM campaign_leads WHERE ${conditions.join(" AND ")}`, params);
    return { removed: rowCount };
  }

  parseLeadsFile(buffer, originalName) {
    return parseLeadsFile(buffer, originalName);
  }

  async listCampaignLeads(campaignId, { page = 1, limit = 20, search = "", status = "", workspaceId } = {}) {
    const pageNum = Math.max(1, Number.parseInt(page, 10) || 1);
    const limitNum = Math.min(Math.max(Number.parseInt(limit, 10) || 20, 1), 200);
    const offset = (pageNum - 1) * limitNum;

    const conditions = ["campaign_id = $1", "workspace_id = $2"];
    const params = [campaignId, workspaceId];

    const searchTerm = String(search || "").trim();
    if (searchTerm) {
      params.push(`%${searchTerm}%`);
      conditions.push(`(email ILIKE $${params.length} OR full_name ILIKE $${params.length} OR company ILIKE $${params.length})`);
    }
    if (["Pending", "Sent", "Replied", "Bounced", "Suppressed", "Failed"].includes(status)) {
      params.push(status);
      conditions.push(`status = $${params.length}`);
    }
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const [itemsResult, totalResult] = await Promise.all([
      db.query(
        `SELECT id, email, full_name, first_name, last_name, company, role, phone, status, raw_data, created_at
         FROM campaign_leads
         ${whereClause}
         ORDER BY id ASC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limitNum, offset]
      ),
      db.query(`SELECT COUNT(*)::int AS count FROM campaign_leads ${whereClause}`, params),
    ]);

    const total = totalResult.rows[0]?.count || 0;

    return {
      items: itemsResult.rows.map(mapCampaignLeadRow),
      page: pageNum,
      limit: limitNum,
      total,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
    };
  }
}

function mapCampaignSummaryRow(row) {
  if (!row) return null;
  const leadsCount = row.leads_count || 0;
  const contactedCount = row.contacted_count || 0;
  const followupCount = row.followup_count || 0;

  return {
    id: row.id,
    name: row.name,
    status: row.status,
    emailEnabled: row.email_enabled !== false,
    callEnabled: row.call_enabled === true,
    callStatus: row.call_status || null,
    linkedinEnabled: row.linkedin_enabled === true,
    linkedinStatus: row.linkedin_status || null,
    mailboxCount: row.mailbox_count || 0,
    sentToday: row.sent_today || 0,
    sentTotal: row.sent_total || 0,
    replyRate: Number(row.reply_rate) || 0,
    bounceRate: Number(row.bounce_rate) || 0,
    startedAt: row.started_at,
    leadsCount,
    contactedCount,
    contactedPercent: leadsCount > 0 ? Math.round((contactedCount / leadsCount) * 1000) / 10 : 0,
    replyCount: row.reply_count || 0,
    positiveReplyRate: null,
    openTrackingSupported: false,
    totalSequenceEmails: leadsCount * (1 + followupCount),
  };
}

function mapCampaignLeadRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    email: row.email,
    fullName: row.full_name,
    firstName: row.first_name,
    lastName: row.last_name,
    company: row.company,
    role: row.role,
    phone: row.phone,
    status: row.status,
    raw: row.raw_data || {},
    createdAt: row.created_at,
  };
}

module.exports = new CampaignService();
// Shared with services/warmupPool.service.js so warmup-pool emails get the same
// compliance footer as regular campaign emails, without duplicating the logic.
module.exports.withOptOutFooter = withOptOutFooter;
