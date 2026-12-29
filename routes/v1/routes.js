const express = require('express');
const router = express.Router();
const userRoutes = require('./user.routes');
const aiModelRoutes = require('./ai-model.routes');
const aiAgentRoutes = require('./ai-agent.routes');
const plusVibeRoutes = require('./plus-vibe.routes');
const messageRoutes = require('./message.routes');
const eventLogRoutes = require('./event-log.routes');
const leadRoutes = require('./lead.routes');
const leadLibraryRoutes = require('./lead-library.routes');
const analyticsRoutes = require('./analytics.routes');
const reviewRoutes = require('./review.routes');
const knowledgeRoutes = require('./knowledge.routes');
const notificationRoutes = require('./notification.routes');
const ghlRoutes = require('./ghl.routes');
const forwardedLeadRoutes = require('./forwarded-lead.routes');
const calendarRoutes = require('./calendar.routes');
const domainRoutes = require('./domain.routes');
const mailboxRoutes = require('./mailbox.routes');
const warmupRoutes = require('./warmup.routes');
const campaignRoutes = require('./campaign.routes');
const inboxRoutes = require('./inbox.routes');
const aiSdrRoutes = require('./aiSdr.routes');
const replierRoutes = require('./replier.routes');
const schedulingRoutes = require('./scheduling.routes');
const emailAccountsRoutes = require('./emailAccounts.routes');
const crmRoutes = require('./crm.routes');
const settingsRoutes = require('./settings.routes');
const aiRoutes = require('./ai.routes');
const warmupPoolRoutes = require('./warmup-pool.routes');
const unsubscribeRoutes = require('./unsubscribe.routes');
const suppressionRoutes = require('./suppression.routes');
const postalRoutes = require('./postal.routes');
const workspaceRoutes = require('./workspace.routes');
const aiKeyRoutes = require('./ai-keys.routes');
const adminRoutes = require('./admin.routes');
const memberRoutes = require('./members.routes');
const workflowRoutes = require('./workflows.routes');
const orderRoutes = require('./orders.routes');

// Public health check; the deploy script reads `version` to confirm the new build is live.
router.get('/health', (req, res) => res.json({ success: true, status: 'ok', version: require('../../config/version').APP_VERSION }));

// User + workspace routes guard themselves (signup/login are public; everything else is per-route).
router.use('/users', userRoutes);
router.use('/workspaces', workspaceRoutes);

// Everything below is tenant data: the caller must be signed in and acting inside a workspace, and services
// must filter by req.workspaceId. Only endpoints with their own secret or no browser session are left public.
const { TenantGuard, tenantGuardExcept, requireProduct } = require('../../middlewares/tenant.middleware');
const coldMailer = requireProduct('cold_mailer');
const autoResponder = requireProduct('auto_responder');

// Shared across products
router.use('/ai-models', TenantGuard, aiModelRoutes);
router.use('/ai-agents', TenantGuard, aiAgentRoutes);
router.use('/messages', TenantGuard, messageRoutes);
router.use('/event-logs', TenantGuard, eventLogRoutes);
router.use('/leads', TenantGuard, leadRoutes);
router.use('/analytics', TenantGuard, analyticsRoutes);
router.use('/knowledge', TenantGuard, knowledgeRoutes);
router.use('/notifications', TenantGuard, notificationRoutes);
router.use('/calendar', tenantGuardExcept('GET /google/callback', 'GET /outlook/callback'), calendarRoutes); // callback is verified via signed OAuth state
// Reading domains/mailboxes is shared (the auto responder and workflows send through mailboxes);
// changing them is Cold Mailer work, so members without that product can't.
const coldMailerForWrites = (req, res, next) => (req.method === 'GET' || req.method === 'HEAD' ? next() : coldMailer(req, res, next));
router.use('/domains', TenantGuard, coldMailerForWrites, domainRoutes);
router.use('/mailboxes', TenantGuard, coldMailerForWrites, mailboxRoutes);

// Auto responder
router.use('/plusvibe', tenantGuardExcept('POST /webhook'), (req, res, next) => (req.path === '/webhook' ? next() : autoResponder(req, res, next)), plusVibeRoutes);
router.use('/ghl', TenantGuard, autoResponder, ghlRoutes);
router.use('/reviews', TenantGuard, autoResponder, reviewRoutes);
router.use('/forwarded-leads', TenantGuard, autoResponder, forwardedLeadRoutes);

// Cold mailer
router.use('/warmup', TenantGuard, coldMailer, warmupRoutes);
router.use('/campaigns', TenantGuard, coldMailer, campaignRoutes);
// CloseVybe tells us a call finished; checked by HMAC signature, so it needs no session.
router.post('/calling/webhook/:key', async (req, res) => {
  const ok = await require('../../services/calling/calling.service')
    .handleWebhook(req.params.key, req.rawBody, req.get('X-Webhook-Signature'))
    .catch((error) => { console.error('Calling webhook failed:', error.message); return false; });
  res.status(ok ? 200 : 401).json({ success: ok });
});
router.use('/calling', TenantGuard, coldMailer, require('./calling.routes').router);
// Unipile's events (sign-ins, replies, accepted invitations), checked by signature.
router.post('/linkedin/webhook', async (req, res) => {
  const engine = require('../../services/linkedin/engine');
  if (!engine.verifySignature(req.rawBody, req.get('unipile-signature'))) return res.status(401).json({ success: false });
  // Answered at once: Unipile gives up after 5 seconds.
  res.status(200).json({ success: true });
  engine.handleEvent(req.body).catch((error) => console.error('LinkedIn webhook failed:', error.message));
});
router.use('/linkedin', TenantGuard, coldMailer, require('./linkedin.routes'));
router.use('/lead-library', TenantGuard, coldMailer, leadLibraryRoutes);
router.use('/suppressions', TenantGuard, coldMailer, suppressionRoutes);
router.use('/mailer-inbox', TenantGuard, coldMailer, inboxRoutes);
router.use('/ai-sdr', TenantGuard, coldMailer, aiSdrRoutes);
router.use('/replier', TenantGuard, replierRoutes);
router.use('/scheduling', TenantGuard, schedulingRoutes);
router.use('/email-accounts', TenantGuard, coldMailer, emailAccountsRoutes);
router.use('/crm', TenantGuard, coldMailer, crmRoutes);
router.use('/settings', TenantGuard, settingsRoutes);
router.use('/ai', TenantGuard, coldMailer, aiRoutes);
// Published sites are public: no login, and the page is served with a locked-down CSP (see services/ai/siteHtml.js).
router.get('/public/sites/:slug', async (req, res) => {
  const out = await require('../../services/ai/sites.service').servePublic({ slug: req.params.slug }).catch(() => ({ status: 500, headers: { 'Content-Type': 'text/plain' }, body: 'Unable to load this site.' }));
  res.set(out.headers).status(out.status).send(out.body);
});
router.use('/warmup-pool', TenantGuard, coldMailer, warmupPoolRoutes);

// Workspace management (owner/admin checks live in the controllers), AI keys, automation workflows
router.use('/members', TenantGuard, memberRoutes);
router.use('/ai-keys', TenantGuard, aiKeyRoutes);
router.use('/workflows', TenantGuard, workflowRoutes);
router.use('/orders', TenantGuard, coldMailer, orderRoutes);

// Support tickets: any signed-in person (no workspace needed); the team side is limited to super admins in the routes.
const { TicketUser, StaffOnly } = require('../../middlewares/ticketUser.middleware');
router.use('/feedback', TicketUser, require('./feedback.routes'));
router.use('/asana', TicketUser, StaffOnly, require('./asana.routes'));
router.use('/support-agent', TicketUser, require('./supportAgent.routes'));

// Platform administration: super admin only, no workspace needed
router.use('/admin', require('../../middlewares/superAdmin.middleware'), adminRoutes);

// Public by design: unsubscribe links (signed token) and provider webhooks (own secret / signature).
router.use('/unsubscribe', unsubscribeRoutes);
router.use('/postal', postalRoutes);
// Backend-only API for the inboxes beyond the per-domain cap. Key-protected (X-Blacked-Key), deliberately undocumented and not used by any UI.
router.use('/internal/blacked-mailboxes', require('../../middlewares/blackedKey.middleware'), require('./blacked.routes'));


module.exports = router;
