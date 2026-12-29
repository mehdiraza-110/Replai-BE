const express = require("express");
const campaignController = require("../../controllers/campaign.controller");
const { leadFileUpload } = require("../../config/multer.config");

// Parsed leads travel back to the server as JSON when the campaign is created, so this cap is lower than the Leads import.
const CAMPAIGN_LEAD_FILE_MAX_MB = 25;

const calling = require("../../services/calling/calling.service");
const { handle } = require("./calling.routes");
const linkedin = require("../../services/linkedin/linkedin.service");

const router = express.Router();

router.get("/", campaignController.listCampaigns);
// Fixed paths must come before "/:id" so they are not read as a campaign id.
router.get("/overview", campaignController.overview);
router.get("/draft", campaignController.getDraft);
router.put("/draft", campaignController.saveDraft);
router.delete("/draft", campaignController.deleteDraft);
router.get("/:id/analytics", campaignController.analytics);
router.put("/:id/targets", campaignController.saveTargets);
router.post("/", campaignController.createCampaign);
router.post("/generate-sequence", campaignController.generateSequence);
router.post("/parse-leads", leadFileUpload(CAMPAIGN_LEAD_FILE_MAX_MB), campaignController.parseLeadsFile);
router.delete("/:id", campaignController.deleteCampaign);
router.get("/:id/leads", campaignController.listCampaignLeads);
router.post("/:id/leads", campaignController.addCampaignLeads);
router.post("/:id/leads/remove", campaignController.removeCampaignLeads);
router.get("/:id/calls", handle((req) => calling.listCalls(req.params.id, req.workspaceId, req.query), "Unable to load calls"));
router.get("/:id/calls/summary", handle((req) => calling.summary(req.params.id, req.workspaceId), "Unable to load calls"));
router.post("/:id/calls/actions", handle((req) => calling.act(req.params.id, req.workspaceId, req.body?.action), "Unable to update calls"));
router.get("/:id/calls/:leadId", handle((req) => calling.callDetail(req.params.id, req.workspaceId, req.params.leadId), "Unable to load the call"));
router.get("/:id/calls/:leadId/recording", handle((req) => calling.recording(req.params.id, req.workspaceId, req.params.leadId), "Unable to load the recording"));
router.get("/:id/linkedin", handle((req) => linkedin.summary(req.params.id, req.workspaceId), "Unable to load LinkedIn"));
router.get("/:id/linkedin/leads", handle((req) => linkedin.listLeads(req.params.id, req.workspaceId, req.query), "Unable to load LinkedIn leads"));
router.post("/:id/linkedin/actions", handle((req) => linkedin.act(req.params.id, req.workspaceId, req.body?.action), "Unable to update LinkedIn"));
router.get("/:id", campaignController.getCampaign);
router.patch("/:id", campaignController.updateCampaign);

module.exports = router;
