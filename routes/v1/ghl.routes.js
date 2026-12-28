const express = require("express");
const ghlController = require("../../controllers/ghl.controller");

const router = express.Router();

router.get("/connection", ghlController.getConnection);
router.put("/connection", ghlController.saveConnection);
router.put("/agency", ghlController.saveAgency);
router.get("/locations", ghlController.listLocations);
router.get("/locations/:locationId/pipelines", ghlController.listPipelines);
router.put("/locations/:locationId/token", ghlController.saveLocationToken);
router.put("/targets", ghlController.setTargets);
router.post("/test", ghlController.testConnection);

module.exports = router;
