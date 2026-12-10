// Microsoft Outlook / Microsoft 365 calendar through Microsoft Graph (delegated OAuth, one calendar per workspace member).
//
// Env: MICROSOFT_CALENDAR_CLIENT_ID, MICROSOFT_CALENDAR_CLIENT_SECRET, MICROSOFT_CALENDAR_REDIRECT_URI and optionally
// MICROSOFT_CALENDAR_TENANT (defaults to "common": work/school and personal accounts). Tokens are stored encrypted in
// calendar_connections with provider = 'outlook', using the same CALENDAR_ENCRYPTION_KEY and signed OAuth state as Google.
const db = require("../config/db.config");
const google = require("./googleCalendar.service");

const { signState, verifyState, encrypt, decrypt, expiryFromSeconds, mapConnectionRow, markRevoked, buildRevokedError, normalizeWorkspaceId, cleanString } = google.shared;

const GRAPH = "https://graph.microsoft.com/v1.0";
const SCOPES = "offline_access User.Read Calendars.ReadWrite";
const EXPIRY_SKEW_MS = 2 * 60 * 1000;
const MAX_BUSY_PAGES = 10;

const tenant = () => cleanString(process.env.MICROSOFT_CALENDAR_TENANT) || "common";
const authBase = () => `https://login.microsoftonline.com/${encodeURIComponent(tenant())}/oauth2/v2.0`;

function configured() {
  return Boolean(process.env.MICROSOFT_CALENDAR_CLIENT_ID && process.env.MICROSOFT_CALENDAR_CLIENT_SECRET && process.env.MICROSOFT_CALENDAR_REDIRECT_URI);
}

function requireEnv(name) {
  const value = cleanString(process.env[name]);
  if (!value) {
    const error = new Error("Outlook Calendar is not set up on this server yet.");
    error.statusCode = 503;
    error.code = "CALENDAR_CONFIG_MISSING";
    throw error;
  }
  return value;
}

async function tokenRequest(form) {
  const response = await fetch(`${authBase()}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: requireEnv("MICROSOFT_CALENDAR_CLIENT_ID"), client_secret: requireEnv("MICROSOFT_CALENDAR_CLIENT_SECRET"), scope: SCOPES, ...form }).toString(),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.error_description || payload.error || `Microsoft token request failed with ${response.status}`);
    error.statusCode = response.status;
    error.msError = payload.error || null;
    throw error;
  }
  return payload;
}

async function graph(accessToken, path, { method = "GET", body, headers = {} } = {}) {
  const response = await fetch(path.startsWith("http") ? path : `${GRAPH}${path}`, {
    method,
    headers: { Authorization: `Bearer ${accessToken}`, ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `Microsoft Graph request failed with ${response.status}`);
    error.statusCode = response.status;
    error.graphCode = payload?.error?.code || null;
    throw error;
  }
  return payload;
}

/** Graph wants a local date-time plus a zone name; we always send UTC. */
const utcLocal = (value) => new Date(value).toISOString().replace(/Z$/, "");
/** Graph returns UTC date-times without a trailing Z when asked for UTC. */
const parseUtc = (value) => new Date(/[zZ]|[+-]\d\d:\d\d$/.test(String(value)) ? value : `${value}Z`).getTime();

class OutlookCalendarService {
  isConfigured() {
    return configured();
  }

  /** Consent URL for a workspace member connecting their own calendar (state carries agentId 0, like Google). */
  getUserAuthUrl(workspaceId, userId) {
    const wsId = normalizeWorkspaceId(workspaceId);
    const uid = Number(userId);
    if (!Number.isInteger(uid) || uid <= 0) throw Object.assign(new Error("A signed-in user is required"), { statusCode: 400 });
    const params = new URLSearchParams({
      client_id: requireEnv("MICROSOFT_CALENDAR_CLIENT_ID"),
      redirect_uri: requireEnv("MICROSOFT_CALENDAR_REDIRECT_URI"),
      response_type: "code",
      response_mode: "query",
      scope: SCOPES,
      prompt: "select_account",
      state: signState(0, wsId, uid),
    });
    return `${authBase()}/authorize?${params.toString()}`;
  }

  async handleCallback(code, state) {
    // The workspace and user come ONLY from the signed state: this endpoint has no session.
    const { agentId, workspaceId, userId } = verifyState(state);
    if (agentId !== 0 || !userId) throw Object.assign(new Error("The Outlook connection request could not be verified"), { statusCode: 400, code: "CALENDAR_STATE_INVALID" });
    if (!cleanString(code)) throw Object.assign(new Error("Microsoft did not return an authorization code"), { statusCode: 400 });

    const { rows: member } = await db.query(`SELECT 1 FROM workspace_members WHERE workspace_id = $1 AND user_id = $2`, [workspaceId, userId]);
    if (member.length === 0) throw Object.assign(new Error("That account is not a member of this workspace."), { statusCode: 403 });

    const tokens = await tokenRequest({ grant_type: "authorization_code", code: String(code), redirect_uri: requireEnv("MICROSOFT_CALENDAR_REDIRECT_URI") });
    const accessToken = cleanString(tokens.access_token);
    const refreshToken = cleanString(tokens.refresh_token);
    if (!accessToken) throw Object.assign(new Error("Microsoft did not return an access token"), { statusCode: 502 });
    if (!refreshToken) throw Object.assign(new Error("Microsoft did not return a refresh token. Connect again and accept all the permissions."), { statusCode: 502 });

    let email = null;
    try {
      const me = await graph(accessToken, "/me?$select=mail,userPrincipalName");
      email = cleanString(me.mail) || cleanString(me.userPrincipalName);
    } catch (_) { /* the address is only a label */ }

    const a = encrypt(accessToken);
    const r = encrypt(refreshToken);
    const result = await db.query(
      `INSERT INTO calendar_connections (workspace_id, user_id, ai_agent_id, provider, google_email, access_token_encrypted, access_token_iv, access_token_tag,
                                         refresh_token_encrypted, refresh_token_iv, refresh_token_tag, token_expiry, calendar_id, status)
       VALUES ($1, $2, NULL, 'outlook', $3, $4, $5, $6, $7, $8, $9, $10, 'primary', 'connected')
       ON CONFLICT (workspace_id, user_id, provider) WHERE user_id IS NOT NULL
       DO UPDATE SET google_email = EXCLUDED.google_email, access_token_encrypted = EXCLUDED.access_token_encrypted, access_token_iv = EXCLUDED.access_token_iv,
                     access_token_tag = EXCLUDED.access_token_tag, refresh_token_encrypted = EXCLUDED.refresh_token_encrypted, refresh_token_iv = EXCLUDED.refresh_token_iv,
                     refresh_token_tag = EXCLUDED.refresh_token_tag, token_expiry = EXCLUDED.token_expiry, status = 'connected', updated_at = now()
       RETURNING id, provider, google_email, status, created_at`,
      [workspaceId, userId, email, a.encrypted, a.iv, a.tag, r.encrypted, r.iv, r.tag, expiryFromSeconds(tokens.expires_in)]
    );
    // One calendar per person: connecting Outlook replaces a Google connection (revoked there too).
    const { rows: other } = await db.query(`SELECT id FROM calendar_connections WHERE workspace_id = $1 AND user_id = $2 AND provider <> 'outlook'`, [workspaceId, userId]);
    for (const row of other) await google.disconnectConnection(row.id, workspaceId).catch(() => null);
    return mapConnectionRow(result.rows[0]);
  }

  /**
   * A usable access token: the stored one while comfortably valid, otherwise a fresh one from the refresh token.
   * Microsoft rotates refresh tokens, so the new one is stored too. When the grant is gone the connection is marked
   * 'revoked' and a CALENDAR_CONNECTION_REVOKED error is thrown.
   */
  async getValidAccessToken(connection) {
    if (!connection) throw Object.assign(new Error("No calendar connection was provided"), { statusCode: 400 });
    const expiresAt = connection.token_expiry ? new Date(connection.token_expiry).getTime() : 0;
    const stored = connection.access_token_encrypted ? decrypt(connection, "access_token") : null;
    if (stored && Number.isFinite(expiresAt) && expiresAt - EXPIRY_SKEW_MS > Date.now()) return stored;

    if (!connection.refresh_token_encrypted) {
      await markRevoked(connection.id, connection.workspace_id);
      throw buildRevokedError("This calendar connection has no refresh token. Reconnect the Outlook account.");
    }

    let tokens;
    try {
      tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: decrypt(connection, "refresh_token") });
    } catch (error) {
      if (error.msError === "invalid_grant" || error.msError === "interaction_required" || error.statusCode === 400) {
        await markRevoked(connection.id, connection.workspace_id);
        throw buildRevokedError("Microsoft no longer lets us use this calendar. Reconnect the Outlook account to resume automatic booking.");
      }
      throw error;
    }
    const accessToken = cleanString(tokens.access_token);
    if (!accessToken) throw new Error("Microsoft did not return a refreshed access token");

    const a = encrypt(accessToken);
    const expiry = expiryFromSeconds(tokens.expires_in);
    const newRefresh = cleanString(tokens.refresh_token);
    const r = newRefresh ? encrypt(newRefresh) : null;
    await db.query(
      `UPDATE calendar_connections
       SET access_token_encrypted = $1, access_token_iv = $2, access_token_tag = $3, token_expiry = $4, status = 'connected', updated_at = now()
           ${r ? ", refresh_token_encrypted = $7, refresh_token_iv = $8, refresh_token_tag = $9" : ""}
       WHERE id = $5 AND workspace_id = $6`,
      [a.encrypted, a.iv, a.tag, expiry, connection.id, connection.workspace_id, ...(r ? [r.encrypted, r.iv, r.tag] : [])]
    );
    Object.assign(connection, { access_token_encrypted: a.encrypted, access_token_iv: a.iv, access_token_tag: a.tag, token_expiry: expiry });
    if (r) Object.assign(connection, { refresh_token_encrypted: r.encrypted, refresh_token_iv: r.iv, refresh_token_tag: r.tag });
    return accessToken;
  }

  /** Busy intervals [{start, end}] in ms. Free and "working elsewhere" time does not block a slot; tentative does. */
  async fetchBusy(connection, timeMin, timeMax) {
    const accessToken = await this.getValidAccessToken(connection);
    const query = new URLSearchParams({ startDateTime: new Date(timeMin).toISOString(), endDateTime: new Date(timeMax).toISOString(), $select: "start,end,showAs,isCancelled", $top: "200" });
    let url = `/me/calendar/calendarView?${query.toString()}`;
    const busy = [];
    for (let page = 0; url && page < MAX_BUSY_PAGES; page += 1) {
      const payload = await graph(accessToken, url, { headers: { Prefer: 'outlook.timezone="UTC"' } });
      for (const event of payload.value || []) {
        if (event.isCancelled || event.showAs === "free" || event.showAs === "workingElsewhere") continue;
        const start = parseUtc(event.start?.dateTime);
        const end = parseUtc(event.end?.dateTime);
        if (Number.isFinite(start) && Number.isFinite(end) && end > start) busy.push({ start, end });
      }
      url = payload["@odata.nextLink"] || null;
    }
    return busy.sort((x, y) => x.start - y.start);
  }

  /**
   * Creates the event with the lead as an attendee (Outlook emails the invite). Uses a Teams meeting unless the
   * workspace has one fixed link. Personal Outlook.com accounts cannot create Teams meetings, so that case retries
   * without one and returns no link rather than failing the booking.
   */
  async createEvent(connection, { summary, description, startTime, endTime, attendees, staticLink }) {
    const accessToken = await this.getValidAccessToken(connection);
    const base = {
      subject: summary,
      body: { contentType: "text", content: staticLink ? `${description}\n\nJoin: ${staticLink}` : description },
      start: { dateTime: utcLocal(startTime), timeZone: "UTC" },
      end: { dateTime: utcLocal(endTime), timeZone: "UTC" },
      attendees: (attendees || []).filter((a) => a?.email).map((a) => ({ emailAddress: { address: a.email, ...(a.displayName ? { name: a.displayName } : {}) }, type: "required" })),
      ...(staticLink ? { location: { displayName: staticLink } } : {}),
    };
    if (staticLink) {
      const event = await graph(accessToken, "/me/events", { method: "POST", body: base });
      return { id: event.id || null, meetLink: staticLink };
    }
    try {
      const event = await graph(accessToken, "/me/events", { method: "POST", body: { ...base, isOnlineMeeting: true, onlineMeetingProvider: "teamsForBusiness" } });
      return { id: event.id || null, meetLink: event.onlineMeeting?.joinUrl || null };
    } catch (error) {
      if (error.statusCode !== 400 && error.statusCode !== 403) throw error;
      const event = await graph(accessToken, "/me/events", { method: "POST", body: base });
      return { id: event.id || null, meetLink: null };
    }
  }

  // Microsoft has no token-revoke endpoint for this flow, so disconnecting just removes the stored tokens.
  async disconnectForUser(workspaceId, userId) {
    const { rowCount } = await db.query(`DELETE FROM calendar_connections WHERE workspace_id = $1 AND user_id = $2 AND provider = 'outlook'`, [workspaceId, userId]);
    return { disconnected: rowCount > 0 };
  }
}

module.exports = new OutlookCalendarService();
module.exports.__testables = { utcLocal, parseUtc };
