// The signed-in person's LinkedIn connection and lead search. Per-campaign LinkedIn is under /campaigns/:id/linkedin.
const express = require("express");
const linkedin = require("../../services/linkedin/linkedin.service");
const { handle } = require("./calling.routes");

const router = express.Router();
// An account belongs to one person: these act on your own only, and an API token or "view as" cannot connect one.
const self = (req) => {
  if (!req.user?.id) throw Object.assign(new Error("Sign in to use LinkedIn."), { statusCode: 403 });
  return [req.workspaceId, req.user.id];
};

router.get("/status", handle((req) => linkedin.status(...self(req)), "Unable to load LinkedIn"));
router.post("/connect", handle((req) => linkedin.connect(...self(req)), "Unable to start the LinkedIn sign-in"));
router.post("/connect/complete", handle((req) => linkedin.completeConnect(...self(req), req.body || {}), "Unable to finish connecting LinkedIn"));
router.delete("/account", handle((req) => linkedin.disconnect(...self(req)), "Unable to disconnect LinkedIn"));
router.get("/search-parameters", handle((req) => linkedin.searchParameters(...self(req), req.query), "Unable to search"));
router.post("/preview", handle((req) => linkedin.preview(...self(req), req.body || {}), "Unable to search LinkedIn"));

module.exports = router;
