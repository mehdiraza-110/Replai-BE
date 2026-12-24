-- The send engine repeatedly asks for a campaign's next Pending lead; without this it reads through every lead of the campaign.
-- CONCURRENTLY so sending is not blocked while it builds: run outside a transaction (no psql -1).
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_campaign_leads_pending ON campaign_leads(campaign_id, id) WHERE status = 'Pending';
