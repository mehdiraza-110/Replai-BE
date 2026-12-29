// A campaign without email has no send engine of its own to speak for it, so its `status` (what lists and filters show)
// is derived from its call and LinkedIn channels. With email, `status` belongs to the email channel and is left alone.
const db = require("../config/db.config");

async function refreshCampaignStatus(campaignId) {
  await db.query(
    `UPDATE campaigns SET updated_at = NOW(), status = CASE
       WHEN (call_enabled AND call_status IN ('live', 'scheduled')) OR (linkedin_enabled AND linkedin_status = 'live') THEN 'Active'
       WHEN (NOT call_enabled OR call_status IN ('completed', 'stopped')) AND (NOT linkedin_enabled OR linkedin_status IN ('completed', 'stopped')) THEN 'Completed'
       ELSE 'Paused' END
     WHERE id = $1 AND NOT email_enabled`,
    [campaignId]
  );
}

module.exports = { refreshCampaignStatus };
