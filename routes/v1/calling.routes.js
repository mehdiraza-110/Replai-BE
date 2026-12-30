// Calling setup for a workspace: status, phone numbers and call agents. Per-campaign calls are under /campaigns/:id/calls.
const express = require("express");
const calling = require("../../services/calling/calling.service");

const router = express.Router();

const handle = (fn, fallback) => async (req, res) => {
  try {
    res.status(200).json({ success: true, message: "OK", data: await fn(req) });
  } catch (error) {
    const status = error.statusCode || 500;
    if (!error.statusCode) console.error(fallback, error);
    res.status(status).json({ success: false, message: error.statusCode ? error.message : fallback, code: error.code || "CALLING_FAILED", data: null });
  }
};
// Numbers carry Twilio credentials and cost money, so they are for owners and admins.
const admins = (req, res, next) =>
  req.user?.isSuperAdmin === true || ["owner", "admin"].includes(req.workspace?.role)
    ? next()
    : res.status(403).json({ success: false, message: "Only workspace owners and admins can manage phone numbers.", code: "CALLING_FORBIDDEN", data: null });

router.get("/status", handle((req) => calling.status(req.workspaceId), "Unable to load calling"));
router.post("/phones", admins, handle((req) => calling.addPhone(req.workspaceId, req.body || {}), "Unable to add the number"));
router.delete("/phones/:id", admins, handle((req) => calling.removePhone(req.workspaceId, req.params.id), "Unable to remove the number"));
router.get("/overview", handle((req) => calling.overview(req.workspaceId), "Unable to load calling"));
router.put("/campaigns/:id", handle((req) => calling.saveCampaignCalling(req.params.id, req.workspaceId, req.body || {}), "Unable to save the calls"));
router.get("/agents", handle((req) => calling.listAgents(req.workspaceId), "Unable to load agents"));
router.post("/agents", handle((req) => calling.createAgent(req.workspaceId, req.body || {}), "Unable to create the agent"));
router.patch("/agents/:id", handle((req) => calling.updateAgent(req.workspaceId, req.params.id, req.body || {}), "Unable to save the agent"));

module.exports = { router, handle };
