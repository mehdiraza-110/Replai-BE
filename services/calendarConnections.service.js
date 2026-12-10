// A workspace member has at most one connected calendar (Google or Outlook). This is the provider-neutral view the
// AI SDR uses; connecting, token refresh, free/busy and event creation live in the per-provider services.
const db = require("../config/db.config");
const google = require("./googleCalendar.service");
const outlook = require("./outlookCalendar.service");

const forConnection = (connection) => (connection?.provider === "outlook" ? outlook : google);

module.exports = {
  forConnection,

  /** The full, token-bearing row of the member's connected calendar. Internal use only. */
  async getConnectedForUser(workspaceId, userId) {
    const { rows } = await db.query(
      `SELECT * FROM calendar_connections WHERE workspace_id = $1 AND user_id = $2 AND status = 'connected' ORDER BY updated_at DESC LIMIT 1`,
      [workspaceId, userId]
    );
    return rows[0] || null;
  },

  /** Token-free status, including revoked connections so the UI can ask to reconnect. */
  async getUserConnectionStatus(workspaceId, userId) {
    const { rows } = await db.query(
      `SELECT id, provider, google_email, status, created_at FROM calendar_connections WHERE workspace_id = $1 AND user_id = $2 ORDER BY updated_at DESC LIMIT 1`,
      [workspaceId, userId]
    );
    return google.shared.mapConnectionRow(rows[0]);
  },

  async disconnectForUser(workspaceId, userId) {
    const results = [await google.disconnectForUser(workspaceId, userId), await outlook.disconnectForUser(workspaceId, userId)];
    return { disconnected: results.some((r) => r.disconnected) };
  },

  configured: () => ({ google: Boolean(process.env.GOOGLE_CALENDAR_CLIENT_ID && process.env.GOOGLE_CALENDAR_CLIENT_SECRET && process.env.GOOGLE_CALENDAR_REDIRECT_URI), outlook: outlook.isConfigured() }),
};
