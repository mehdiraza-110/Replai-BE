const crypto = require("crypto");
const db = require("../config/db.config");
const eventLogService = require("./eventLog.service");

const GHL_API_BASE_URL = process.env.GHL_API_BASE_URL || "https://services.leadconnectorhq.com";
const GHL_API_VERSION = process.env.GHL_API_VERSION || "2021-07-28";

class GhlService {
  async getConnection(workspaceId) {
    const integration = await getActiveIntegration(workspaceId);

    const serverKeyAvailable = serverKeyAllowed(workspaceId);
    if (!integration) {
      return { ...buildDisconnectedState(), serverKeyAvailable };
    }

    return { ...mapIntegrationRow(integration), serverKeyAvailable };
  }

  async saveConnection(workspaceId, data) {
    const startedAt = Date.now();
    const apiKey = cleanString(data.apiKey);
    const locationId = cleanString(data.locationId);

    if (!locationId) {
      const error = new Error("GHL location ID is required");
      error.statusCode = 400;
      throw error;
    }

    const existing = await getActiveIntegration(workspaceId);
    const encryptedKey = apiKey ? encrypt(apiKey) : null;

    if (!existing && !encryptedKey) {
      const error = new Error("GHL API key is required");
      error.statusCode = 400;
      throw error;
    }

    const values = [locationId, cleanString(data.locationName), data.createdBy ?? null];

    if (existing) {
      const keyUpdate = encryptedKey ? `api_key_encrypted = $4, api_key_iv = $5, api_key_tag = $6,` : "";
      const keyValues = encryptedKey ? [encryptedKey.encrypted, encryptedKey.iv, encryptedKey.tag] : [];

      const result = await db.query(
        `UPDATE ghl_integrations
         SET location_id = $1,
             location_name = $2,
             ${keyUpdate}
             connection_status = 'Configured',
             api_status = 'Not tested',
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $${4 + keyValues.length} AND workspace_id = $${5 + keyValues.length} AND is_deleted = FALSE
         RETURNING *`,
        [...values.slice(0, 2), ...keyValues, existing.id, workspaceId]
      );

      const mapped = mapIntegrationRow(result.rows[0]);
      await eventLogService.record({
        eventType: "ghl.connection.updated",
        source: "ghl",
        appWorkspaceId: workspaceId,
        status: "Success",
        workspaceId: mapped.locationId,
        workspaceName: mapped.locationName,
        durationMs: Date.now() - startedAt,
        createdBy: data.createdBy,
        metadata: { apiKeyRotated: Boolean(encryptedKey) },
      });

      return mapped;
    }

    const result = await db.query(
      `INSERT INTO ghl_integrations (
        location_id,
        location_name,
        created_by,
        api_key_encrypted,
        api_key_iv,
        api_key_tag,
        connection_status,
        api_status,
        workspace_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'Configured', 'Not tested', $7)
      RETURNING *`,
      [...values, encryptedKey.encrypted, encryptedKey.iv, encryptedKey.tag, workspaceId]
    );

    const mapped = mapIntegrationRow(result.rows[0]);
    await eventLogService.record({
      eventType: "ghl.connection.created",
      source: "ghl",
      appWorkspaceId: workspaceId,
      status: "Success",
      workspaceId: mapped.locationId,
      workspaceName: mapped.locationName,
      durationMs: Date.now() - startedAt,
      createdBy: data.createdBy,
      metadata: {},
    });

    return mapped;
  }

  async testConnection(workspaceId, data = {}) {
    const startedAt = Date.now();
    const integration = await getIntegrationOrThrow(workspaceId);
    const apiKey = cleanString(data.apiKey) || resolveApiKey(integration);
    const locationId = cleanString(data.locationId) || integration.location_id;

    try {
      if (!locationId) {
        // Agency connection: no single location to read, so prove the key works by listing sub-accounts.
        const companyId = integration.company_id || (integration.use_server_key ? process.env.GHL_COMPANY_ID : null);
        const found = await searchLocations(apiKey, companyId, 1);
        const result = await db.query(
          `UPDATE ghl_integrations
           SET connection_status = 'Connected', api_status = 'Connected', last_api_request = NOW(), last_error = NULL, updated_at = NOW()
           WHERE id = $1 AND workspace_id = $2 RETURNING *`,
          [integration.id, workspaceId]
        );
        void found;
        return mapIntegrationRow(result.rows[0]);
      }

      const location = await ghlRequest(`/locations/${encodeURIComponent(locationId)}`, apiKey);
      const locationName = cleanString(location?.location?.name || location?.name) || integration.location_name;

      const result = await db.query(
        `UPDATE ghl_integrations
         SET connection_status = 'Connected',
             api_status = 'Connected',
             location_id = $1,
             location_name = COALESCE($2, location_name),
             last_api_request = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $3 AND workspace_id = $4
         RETURNING *`,
        [locationId, locationName, integration.id, workspaceId]
      );

      const mapped = mapIntegrationRow(result.rows[0]);
      await eventLogService.record({
        eventType: "ghl.connection.tested",
        source: "ghl",
        appWorkspaceId: workspaceId,
        status: "Success",
        workspaceId: mapped.locationId,
        workspaceName: mapped.locationName,
        durationMs: Date.now() - startedAt,
        metadata: {},
      });

      return mapped;
    } catch (error) {
      await markIntegrationFailure(integration.id, error.message, workspaceId);
      await eventLogService.record({
        eventType: "ghl.connection.test_failed",
        source: "ghl",
        appWorkspaceId: workspaceId,
        status: "Failed",
        workspaceId: integration.location_id,
        workspaceName: integration.location_name,
        durationMs: Date.now() - startedAt,
        errorMessage: error.message,
      });
      throw error;
    }
  }

  /**
   * Agency (or single-location) connection with a private integration key. `useServerKey` borrows the key from the
   * backend .env (GHL_PRIVATE_API_KEY) and is only allowed for workspaces listed in GHL_SERVER_KEY_WORKSPACE_IDS.
   * When GHL ships a registered app this is where an OAuth token would be stored instead (auth_type = 'oauth').
   */
  async saveAgencyConnection(workspaceId, data) {
    const useServerKey = Boolean(data.useServerKey);
    const apiKey = cleanString(data.apiKey);
    const companyId = cleanString(data.companyId) || (useServerKey ? cleanString(process.env.GHL_COMPANY_ID) : null);

    if (useServerKey && !serverKeyAllowed(workspaceId)) {
      throw httpError(403, "The shared GHL key is not enabled for this workspace");
    }
    // mode "agency": the key sees many sub-accounts, so the company id is required and no single location is pinned.
    const agencyMode = data.mode === "agency";
    if (agencyMode && !companyId) throw httpError(400, "Agency company ID is required for an agency connection");
    const existing = await getActiveIntegration(workspaceId);
    if (!useServerKey && !apiKey && !existing?.api_key_encrypted) throw httpError(400, "GHL private integration key is required");

    const encrypted = apiKey && !useServerKey ? encrypt(apiKey) : null;
    const startedAt = Date.now();
    let row;
    if (existing) {
      const result = await db.query(
        `UPDATE ghl_integrations
            SET use_server_key = $1,
                company_id = $2,
                api_key_encrypted = CASE WHEN $1 THEN NULL WHEN $3::text IS NOT NULL THEN $3 ELSE api_key_encrypted END,
                api_key_iv        = CASE WHEN $1 THEN NULL WHEN $3::text IS NOT NULL THEN $4 ELSE api_key_iv END,
                api_key_tag       = CASE WHEN $1 THEN NULL WHEN $3::text IS NOT NULL THEN $5 ELSE api_key_tag END,
                connection_status = 'Configured', api_status = 'Not tested', last_error = NULL, updated_at = NOW()
          WHERE id = $6 AND workspace_id = $7 RETURNING *`,
        [useServerKey, companyId, encrypted?.encrypted ?? null, encrypted?.iv ?? null, encrypted?.tag ?? null, existing.id, workspaceId]
      );
      row = result.rows[0];
    } else {
      const result = await db.query(
        `INSERT INTO ghl_integrations (workspace_id, company_id, use_server_key, api_key_encrypted, api_key_iv, api_key_tag, connection_status, api_status, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Configured', 'Not tested', $7) RETURNING *`,
        [workspaceId, companyId, useServerKey, encrypted?.encrypted ?? null, encrypted?.iv ?? null, encrypted?.tag ?? null, data.createdBy ?? null]
      );
      row = result.rows[0];
    }
    await eventLogService.record({
      eventType: "ghl.agency.saved", source: "ghl", appWorkspaceId: workspaceId, status: "Success",
      durationMs: Date.now() - startedAt, createdBy: data.createdBy, metadata: { useServerKey, hasCompanyId: Boolean(companyId) },
    });
    const locationId = cleanString(data.locationId);
    if (agencyMode) {
      // Switching from a sub-account key: forget the old single location so sub-accounts are listed from the agency.
      const r = await db.query(`UPDATE ghl_integrations SET location_id = NULL, location_name = NULL, updated_at = NOW() WHERE id = $1 RETURNING *`, [row.id]);
      row = r.rows[0];
    } else if (locationId) {
      // Location-level key: there is exactly one sub-account, so it is the destination.
      const r = await db.query(`UPDATE ghl_integrations SET location_id = $1, updated_at = NOW() WHERE id = $2 RETURNING *`, [locationId, row.id]);
      row = r.rows[0];
    }
    return { ...mapIntegrationRow(row), serverKeyAvailable: serverKeyAllowed(workspaceId) };
  }

  /** Sub-accounts the saved key can see, flagged with the ones currently receiving leads. */
  async listLocations(workspaceId) {
    const integration = await getActiveIntegration(workspaceId);
    if (!integration) throw httpError(400, "Connect GHL first");
    const apiKey = resolveApiKey(integration);
    const companyId = integration.company_id || (integration.use_server_key ? cleanString(process.env.GHL_COMPANY_ID) : null);
    let locations;
    try {
      locations = await searchLocations(apiKey, companyId);
    } catch (error) {
      // A sub-account (location-level) key cannot search; fall back to the single location it belongs to.
      if (integration.location_id && [401, 403, 404, 422].includes(error.statusCode)) {
        const one = await ghlRequest(`/locations/${encodeURIComponent(integration.location_id)}`, apiKey);
        const loc = one?.location || one;
        locations = [{ id: integration.location_id, name: cleanString(loc?.name) || integration.location_name || integration.location_id }];
      } else {
        throw error;
      }
    }
    const selected = new Set((integration.target_locations || []).map((l) => l.id));
    return locations.map((l) => ({ ...l, selected: selected.has(l.id), tokenConfigured: Boolean(integration.location_tokens?.[l.id]) }));
  }

  /**
   * Pipelines and stages of one sub-account, for the pickers. The location must be one this workspace's key can see
   * (so a shared agency key can never be used to browse someone else's sub-accounts).
   */
  async listPipelines(workspaceId, locationId) {
    const id = cleanString(locationId);
    if (!id) throw httpError(400, "Location is required");
    const integration = await getActiveIntegration(workspaceId);
    if (!integration) throw httpError(400, "Connect GHL first");
    const known = new Set([integration.location_id, ...(integration.target_locations || []).map((t) => t.id)].filter(Boolean));
    if (!known.has(id) && !(await this.listLocations(workspaceId)).some((l) => l.id === id)) {
      throw httpError(404, "That GHL location is not available to this workspace");
    }
    try {
      return await fetchPipelines(locationKey(integration, id), id);
    } catch (error) {
      if (error.statusCode === 401 || error.statusCode === 403) {
        throw httpError(400, integration.location_tokens?.[id]
          ? `GHL refused this sub-account's token: "${String(error.message).replace(/\d{3,}/g, "…")}". It needs the opportunities.readonly scope.`
          : "Add this sub-account's own token below. The agency token can list sub-accounts but cannot read their pipelines.");
      }
      throw error;
    }
  }

  /**
   * Stores a sub-account's own token (created inside that sub-account under Settings > Private Integrations). The token is
   * tried against the pipelines endpoint first, so a token that cannot work is never saved. Returns the pipelines it can see.
   */
  async saveLocationToken(workspaceId, locationId, token) {
    const id = cleanString(locationId);
    const value = cleanString(token);
    if (!id) throw httpError(400, "Location is required");
    if (!value) throw httpError(400, "Paste this sub-account's private integration token");
    const integration = await getActiveIntegration(workspaceId);
    if (!integration) throw httpError(400, "Connect GHL first");
    if (!(await this.listLocations(workspaceId)).some((l) => l.id === id)) throw httpError(404, "That GHL location is not available to this workspace");
    let pipelines;
    try {
      pipelines = await fetchPipelines(value, id);
    } catch (error) {
      if (error.statusCode === 401 || error.statusCode === 403 || error.statusCode === 422) {
        throw httpError(400, `GHL did not accept this token for the sub-account: "${String(error.message).replace(/\d{3,}/g, "…")}". Create it inside that sub-account with the opportunities and contacts scopes.`);
      }
      throw error;
    }
    const tokens = { ...(integration.location_tokens || {}), [id]: encryptToken(value) };
    const result = await db.query(`UPDATE ghl_integrations SET location_tokens = $1::jsonb, updated_at = NOW() WHERE id = $2 AND workspace_id = $3 RETURNING *`, [JSON.stringify(tokens), integration.id, workspaceId]);
    return { connection: mapIntegrationRow(result.rows[0]), pipelines };
  }

  /**
   * Validates a campaign's destination and returns what to store. The location must already be one of the workspace's
   * selected sub-accounts; pipeline and stage must exist in it right now. Names are re-read from GHL.
   */
  async resolveCampaignMapping(workspaceId, { locationId, pipelineId, stageId } = {}) {
    const integration = await getActiveIntegration(workspaceId);
    if (!integration) throw httpError(400, "Connect GHL first");
    const target = (integration.target_locations || []).find((t) => t.id === cleanString(locationId));
    if (!target) throw httpError(400, "Choose one of the GHL sub-accounts selected under Integrations");
    const found = await findPipelineStage(locationKey(integration, target.id), target.id, cleanString(pipelineId), cleanString(stageId));
    return { locationId: target.id, locationName: target.name || target.id, pipelineId: found.pipeline.id, pipelineName: found.pipeline.name, stageId: found.stage.id, stageName: found.stage.name };
  }

  /** Chooses which sub-accounts receive leads. Names are re-read from GHL so the client cannot inject ids it cannot see. */
  async setTargets(workspaceId, { locationIds, pushPositiveLeads, pipelines } = {}) {
    const integration = await getActiveIntegration(workspaceId);
    if (!integration) throw httpError(400, "Connect GHL first");
    const ids = [...new Set((Array.isArray(locationIds) ? locationIds : []).map(cleanString).filter(Boolean))];
    const available = ids.length ? await this.listLocations(workspaceId) : [];
    const byId = new Map(available.map((l) => [l.id, l]));
    const unknown = ids.filter((id) => !byId.has(id));
    if (unknown.length) throw httpError(400, `Unknown GHL location(s): ${unknown.join(", ")}`);
    const targets = ids.map((id) => ({ id, name: byId.get(id).name || id }));
    // Optional per-location opportunity pipeline: { [locationId]: { pipelineId, stageId } }. Names are re-read from GHL.
    for (const t of targets) {
      const want = pipelines && pipelines[t.id];
      if (!want) continue;
      const found = await findPipelineStage(locationKey(integration, t.id), t.id, cleanString(want.pipelineId), cleanString(want.stageId));
      t.pipelineId = found.pipeline.id;
      t.pipelineName = found.pipeline.name;
      t.stageId = found.stage.id;
      t.stageName = found.stage.name;
    }
    const result = await db.query(
      `UPDATE ghl_integrations
          SET target_locations = $1::jsonb,
              push_positive_leads = COALESCE($2, push_positive_leads),
              location_id = COALESCE($3, location_id),
              location_name = COALESCE($4, location_name),
              updated_at = NOW()
        WHERE id = $5 AND workspace_id = $6 RETURNING *`,
      [JSON.stringify(targets), typeof pushPositiveLeads === "boolean" ? pushPositiveLeads : null, targets[0]?.id ?? null, targets[0]?.name ?? null, integration.id, workspaceId]
    );
    return mapIntegrationRow(result.rows[0]);
  }

  /**
   * Pushes a positive lead into every selected GHL sub-account: upserts the contact (tagged), then adds a note with
   * the reply. Per-location failures are isolated. Never throws.
   */
  async pushPositiveLead({ workspaceId, leadEmail, leadName, campaignName, subject, reply, source, campaignId = null }) {
    try {
      const email = cleanString(leadEmail);
      if (!workspaceId || !email) return { pushed: 0, reason: "missing_ids" };
      const integration = await getActiveIntegration(workspaceId);
      let targets = integration?.target_locations || [];
      if (!integration || !integration.push_positive_leads || !targets.length) return { pushed: 0, reason: "no_targets" };

      // A campaign with its own destination sends its leads only there (never to the workspace's other sub-accounts).
      const mapping = campaignId ? await getCampaignMapping(workspaceId, campaignId) : null;
      if (mapping) {
        const selected = targets.find((t) => t.id === mapping.ghl_location_id);
        if (!selected) return { pushed: 0, reason: "mapped_location_not_selected" };
        targets = [{ id: selected.id, name: selected.name, pipelineId: mapping.ghl_pipeline_id, pipelineName: mapping.ghl_pipeline_name, stageId: mapping.ghl_stage_id, stageName: mapping.ghl_stage_name }];
      }

      const name = cleanString(leadName);
      const [firstName, ...rest] = (name && name !== email ? name : "").split(/\s+/).filter(Boolean);
      const tags = ["sendvybe", "positive-reply", ...(cleanString(campaignName) ? [cleanString(campaignName).slice(0, 60)] : [])];
      const preview = String(reply || "").replace(/\s+/g, " ").trim().slice(0, 1000);
      const note = [
        "Positive reply received via SendVybe.",
        campaignName ? `Campaign: ${campaignName}` : "",
        subject ? `Subject: ${subject}` : "",
        preview ? `\n"${preview}"` : "",
      ].filter(Boolean).join("\n");

      let pushed = 0;
      for (const target of targets) {
        const startedAt = Date.now();
        try {
          const apiKey = locationKey(integration, target.id);
          const contact = await ghlRequest("/contacts/upsert", apiKey, {
            method: "POST",
            body: {
              locationId: target.id, email, tags, source: "SendVybe",
              ...(firstName ? { firstName } : {}), ...(rest.length ? { lastName: rest.join(" ") } : {}),
            },
          });
          const contactId = contact?.contact?.id || contact?.id;
          if (!contactId) throw new Error("GHL did not return a contact ID for this lead");
          // The contact is what matters; a note failure should not mark the push as failed.
          await ghlRequest(`/contacts/${encodeURIComponent(contactId)}/notes`, apiKey, { method: "POST", body: { body: note } }).catch(() => {});
          // Pipeline destination: one opportunity per contact in that pipeline (never duplicated on a second reply).
          let opportunityId = null;
          if (target.pipelineId && target.stageId) {
            opportunityId = await ensureOpportunity(apiKey, {
              locationId: target.id, contactId, pipelineId: target.pipelineId, stageId: target.stageId,
              name: name && name !== email ? name : email,
            });
          }
          pushed += 1;
          await db.query(
            `UPDATE ghl_integrations SET synced_leads = synced_leads + 1, last_api_request = NOW(), last_sync_at = NOW(), last_error = NULL, updated_at = NOW() WHERE id = $1`,
            [integration.id]
          );
          await eventLogService.record({
            eventType: "ghl.lead.pushed", source: "ghl", appWorkspaceId: workspaceId, status: "Success",
            workspaceId: target.id, workspaceName: target.name, campaignName, leadEmail: email,
            durationMs: Date.now() - startedAt, metadata: { contactId, opportunityId, pipeline: target.pipelineName || null, stage: target.stageName || null, origin: source || null },
          });
        } catch (error) {
          await db.query(`UPDATE ghl_integrations SET last_error = $1, last_api_request = NOW(), updated_at = NOW() WHERE id = $2`, [error.message, integration.id]).catch(() => {});
          await eventLogService.record({
            eventType: "ghl.lead.push_failed", source: "ghl", appWorkspaceId: workspaceId, status: "Failed",
            workspaceId: target.id, workspaceName: target.name, campaignName, leadEmail: email,
            durationMs: Date.now() - startedAt, errorMessage: error.message,
          });
        }
      }
      return { pushed, targets: targets.length };
    } catch (error) {
      console.error("GHL lead push failed:", error.message);
      return { pushed: 0, reason: "error", error: error.message };
    }
  }

  /**
   * Best-effort push of a lead's reply into GHL Conversations, once an AI agent's
   * reply has actually gone out (either auto-sent, or approved by a human reviewer).
   * Never throws — a misconfigured or unreachable GHL connection should not block
   * the reply from being sent to the lead through the primary channel.
   */
  async syncLeadConversation({ workspaceId, leadEmail, leadName, subject, body, direction = "outbound" }) {
    const startedAt = Date.now();
    const email = cleanString(leadEmail);

    if (!email) return { synced: false, reason: "missing_lead_email" };

    if (!workspaceId) return { synced: false, reason: "missing_workspace" };

    const integration = await getActiveIntegration(workspaceId);
    if (!integration || integration.connection_status !== "Connected" || !integration.location_id) {
      return { synced: false, reason: "not_connected" };
    }

    try {
      const apiKey = locationKey(integration, integration.location_id);
      const contact = await ghlRequest("/contacts/upsert", apiKey, {
        method: "POST",
        body: {
          locationId: integration.location_id,
          email,
          name: cleanString(leadName) || email,
        },
      });
      const contactId = contact?.contact?.id || contact?.id;

      if (!contactId) {
        throw new Error("GHL did not return a contact ID for this lead");
      }

      await ghlRequest("/conversations/messages", apiKey, {
        method: "POST",
        body: {
          type: "Email",
          contactId,
          subject: cleanString(subject) || "Reply from SendVybe AI agent",
          message: cleanString(body) || "",
          direction,
        },
      });

      await db.query(
        `UPDATE ghl_integrations
         SET synced_leads = synced_leads + 1,
             last_api_request = NOW(),
             last_sync_at = NOW(),
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [integration.id, workspaceId]
      );

      await eventLogService.record({
        eventType: "ghl.conversation.synced",
        source: "ghl",
        appWorkspaceId: workspaceId,
        status: "Success",
        workspaceId: integration.location_id,
        workspaceName: integration.location_name,
        leadEmail: email,
        durationMs: Date.now() - startedAt,
        metadata: { contactId },
      });

      return { synced: true, contactId };
    } catch (error) {
      await markIntegrationFailure(integration.id, error.message, workspaceId);
      await eventLogService.record({
        eventType: "ghl.conversation.sync_failed",
        source: "ghl",
        appWorkspaceId: workspaceId,
        status: "Failed",
        workspaceId: integration.location_id,
        workspaceName: integration.location_name,
        leadEmail: email,
        durationMs: Date.now() - startedAt,
        errorMessage: error.message,
      });

      return { synced: false, reason: "request_failed", error: error.message };
    }
  }
}

async function getActiveIntegration(workspaceId) {
  const result = await db.query(
    `SELECT *
     FROM ghl_integrations
     WHERE workspace_id = $1 AND is_deleted = FALSE
     ORDER BY updated_at DESC
     LIMIT 1`,
    [workspaceId]
  );

  return result.rows[0] || null;
}

async function getIntegrationOrThrow(workspaceId) {
  const integration = await getActiveIntegration(workspaceId);

  if (!integration) {
    const error = new Error("Configure GHL before testing the connection");
    error.statusCode = 400;
    throw error;
  }

  return integration;
}

async function ghlRequest(path, apiKey, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);

  try {
    const response = await fetch(`${GHL_API_BASE_URL}${path}`, {
      method: options.method || "GET",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Version: GHL_API_VERSION,
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({}));

    if (!response.ok) {
      const error = new Error(payload.message || payload.error || `GHL request failed with ${response.status}`);
      error.statusCode = response.status;
      throw error;
    }

    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

/** The campaign's saved GHL destination, or null. Scoped to the workspace, so another tenant's campaign id finds nothing. */
async function getCampaignMapping(workspaceId, campaignId) {
  const id = Number(campaignId);
  if (!Number.isInteger(id)) return null;
  const { rows } = await db.query(
    `SELECT ghl_location_id, ghl_pipeline_id, ghl_pipeline_name, ghl_stage_id, ghl_stage_name
       FROM campaigns WHERE id = $1 AND workspace_id = $2 AND is_deleted = FALSE`,
    [id, workspaceId]
  );
  const row = rows[0];
  return row && row.ghl_location_id && row.ghl_pipeline_id && row.ghl_stage_id ? row : null;
}

/** A location's pipelines as [{ id, name, stages: [{ id, name }] }] in the order GHL shows them. */
async function fetchPipelines(apiKey, locationId) {
  const data = await ghlRequest(`/opportunities/pipelines?locationId=${encodeURIComponent(locationId)}`, apiKey);
  return (Array.isArray(data?.pipelines) ? data.pipelines : []).map((p) => ({
    id: String(p.id),
    name: cleanString(p.name) || "Untitled pipeline",
    stages: (Array.isArray(p.stages) ? p.stages : [])
      .map((st, index) => ({ id: String(st.id), name: cleanString(st.name) || "Untitled stage", position: Number.isFinite(Number(st.position)) ? Number(st.position) : index }))
      .sort((a, b) => a.position - b.position)
      .map(({ id, name }) => ({ id, name })),
  }));
}

/** Reads a location's pipelines and returns the named pipeline + stage, or throws a 400 the UI can show. */
async function findPipelineStage(apiKey, locationId, pipelineId, stageId) {
  if (!pipelineId || !stageId) throw httpError(400, "Choose both a pipeline and a stage");
  const data = await ghlRequest(`/opportunities/pipelines?locationId=${encodeURIComponent(locationId)}`, apiKey);
  const pipeline = (data.pipelines || []).find((p) => p.id === pipelineId);
  if (!pipeline) throw httpError(400, `Pipeline ${pipelineId} was not found in that GHL location`);
  const stage = (pipeline.stages || []).find((st) => st.id === stageId);
  if (!stage) throw httpError(400, `Stage ${stageId} was not found in pipeline "${pipeline.name}"`);
  return { pipeline: { id: pipeline.id, name: pipeline.name }, stage: { id: stage.id, name: stage.name } };
}

/** Creates the opportunity unless the contact already has one in this pipeline. Returns its id. */
async function ensureOpportunity(apiKey, { locationId, contactId, pipelineId, stageId, name }) {
  const find = async () => {
    const qs = new URLSearchParams({ location_id: locationId, contact_id: contactId, pipeline_id: pipelineId, limit: "1" });
    const existing = await ghlRequest(`/opportunities/search?${qs}`, apiKey).catch(() => null);
    return existing?.opportunities?.[0]?.id || null;
  };
  const found = await find();
  if (found) return found;
  try {
    const created = await ghlRequest("/opportunities/", apiKey, {
      method: "POST",
      body: { pipelineId, locationId, name: String(name).slice(0, 200), pipelineStageId: stageId, status: "open", contactId, source: "SendVybe" },
    });
    return created?.opportunity?.id || created?.id || null;
  } catch (error) {
    // GHL's search index can lag a few seconds behind a create: a "duplicate" answer means it is already there.
    if (/duplicate/i.test(error.message)) {
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return (await find()) || null;
    }
    throw error;
  }
}

async function markIntegrationFailure(integrationId, message, workspaceId) {
  await db.query(
    `UPDATE ghl_integrations
     SET connection_status = 'Error',
         api_status = 'Failed',
         last_api_request = NOW(),
         last_error = $1,
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [message, integrationId, workspaceId]
  );
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

/** The platform key in .env may only be borrowed by the workspaces named in GHL_SERVER_KEY_WORKSPACE_IDS. */
function serverKeyAllowed(workspaceId) {
  if (!process.env.GHL_PRIVATE_API_KEY) return false;
  const ids = String(process.env.GHL_SERVER_KEY_WORKSPACE_IDS || "").split(/[,;\s]+/).filter(Boolean);
  return ids.includes(String(workspaceId));
}

function resolveApiKey(integration) {
  if (integration.use_server_key) {
    if (!serverKeyAllowed(integration.workspace_id)) throw httpError(400, "The shared GHL key is not available for this workspace");
    return process.env.GHL_PRIVATE_API_KEY;
  }
  if (!integration.api_key_encrypted) throw httpError(400, "GHL API key is not configured");
  return decrypt(integration);
}

async function searchLocations(apiKey, companyId, max = 500) {
  const out = [];
  const limit = Math.min(100, max);
  for (let skip = 0; skip < max; skip += limit) {
    const qs = new URLSearchParams({ limit: String(limit), skip: String(skip) });
    if (companyId) qs.set("companyId", companyId);
    const page = await ghlRequest(`/locations/search?${qs}`, apiKey);
    const rows = Array.isArray(page?.locations) ? page.locations : [];
    for (const l of rows) out.push({ id: l.id, name: cleanString(l.name) || l.id, email: cleanString(l.email) });
    if (rows.length < limit) break;
  }
  return out;
}

function mapIntegrationRow(row) {
  return {
    id: row.id,
    provider: "GHL",
    locationId: row.location_id,
    locationName: row.location_name,
    apiKeyConfigured: Boolean(row.api_key_encrypted) || Boolean(row.use_server_key),
    apiKeyPreview: row.api_key_encrypted || row.use_server_key ? "••••••••" : null,
    authType: row.auth_type || "private_key",
    companyId: row.company_id || "",
    useServerKey: Boolean(row.use_server_key),
    targetLocations: (row.target_locations || []).map((t) => ({ ...t, tokenConfigured: Boolean(row.location_tokens?.[t.id]) })),
    pushPositiveLeads: row.push_positive_leads !== false,
    connectionStatus: row.connection_status,
    apiStatus: row.api_status,
    syncedLeads: row.synced_leads,
    lastApiRequest: row.last_api_request,
    lastSync: row.last_sync_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  };
}

function buildDisconnectedState() {
  return {
    id: null,
    provider: "GHL",
    locationId: "",
    locationName: "",
    apiKeyConfigured: false,
    apiKeyPreview: null,
    authType: "private_key",
    companyId: "",
    useServerKey: false,
    targetLocations: [],
    pushPositiveLeads: true,
    connectionStatus: "Disconnected",
    apiStatus: "Not configured",
    syncedLeads: 0,
    lastApiRequest: null,
    lastSync: null,
    lastError: null,
    updatedAt: null,
  };
}

/** The key to use inside one sub-account: its own token when saved, else the workspace key. */
function locationKey(integration, locationId) {
  const own = locationId && integration.location_tokens?.[locationId];
  return own ? decryptToken(own) : resolveApiKey(integration);
}

function encryptToken(value) {
  const { encrypted, iv, tag } = encrypt(value);
  return `${iv}.${tag}.${encrypted}`;
}

function decryptToken(packed) {
  const [iv, tag, encrypted] = String(packed).split(".");
  return decrypt({ api_key_iv: iv, api_key_tag: tag, api_key_encrypted: encrypted });
}

function encrypt(value) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    encrypted: encrypted.toString("hex"),
    iv: iv.toString("hex"),
    tag: tag.toString("hex"),
  };
}

function decrypt(row) {
  const decipher = crypto.createDecipheriv("aes-256-gcm", getEncryptionKey(), Buffer.from(row.api_key_iv, "hex"));
  decipher.setAuthTag(Buffer.from(row.api_key_tag, "hex"));

  return Buffer.concat([
    decipher.update(Buffer.from(row.api_key_encrypted, "hex")),
    decipher.final(),
  ]).toString("utf8");
}

function getEncryptionKey() {
  const secret = process.env.GHL_SECRET_KEY || process.env.JWT_SECRET || process.env.DB_PASSWORD || "replai-local-ghl-secret";
  return crypto.createHash("sha256").update(secret).digest();
}

function cleanString(value) {
  if (value === undefined || value === null) return null;

  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

module.exports = new GhlService();
