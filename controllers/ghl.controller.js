const ghlService = require("../services/ghl.service");

async function getConnection(req, res) {
  try {
    const data = await ghlService.getConnection(req.workspaceId);

    res.status(200).json({
      success: true,
      message: "GHL connection fetched successfully",
      data,
    });
  } catch (error) {
    sendError(res, error, "Unable to fetch GHL connection");
  }
}

async function saveConnection(req, res) {
  try {
    const data = await ghlService.saveConnection(req.workspaceId, {
      ...req.body,
      createdBy: req.user?.id ?? null,
    });

    res.status(200).json({
      success: true,
      message: "GHL connection saved successfully",
      data,
    });
  } catch (error) {
    sendError(res, error, "Unable to save GHL connection");
  }
}

async function testConnection(req, res) {
  try {
    const data = await ghlService.testConnection(req.workspaceId, req.body);

    res.status(200).json({
      success: true,
      message: "GHL connection tested successfully",
      data,
    });
  } catch (error) {
    sendError(res, error, "Unable to test GHL connection");
  }
}

async function saveAgency(req, res) {
  try {
    const data = await ghlService.saveAgencyConnection(req.workspaceId, { ...req.body, createdBy: req.user?.id ?? null });
    res.status(200).json({ success: true, message: "GHL agency connection saved successfully", data });
  } catch (error) {
    sendError(res, error, "Unable to save GHL agency connection");
  }
}

async function listLocations(req, res) {
  try {
    const data = await ghlService.listLocations(req.workspaceId);
    res.status(200).json({ success: true, message: "GHL locations fetched successfully", data });
  } catch (error) {
    sendError(res, error, "Unable to fetch GHL locations");
  }
}

async function listPipelines(req, res) {
  try {
    const data = await ghlService.listPipelines(req.workspaceId, req.params.locationId);
    res.status(200).json({ success: true, message: "GHL pipelines fetched successfully", data });
  } catch (error) {
    sendError(res, error, "Unable to fetch GHL pipelines");
  }
}

async function saveLocationToken(req, res) {
  try {
    const data = await ghlService.saveLocationToken(req.workspaceId, req.params.locationId, req.body?.token);
    res.status(200).json({ success: true, message: "Sub-account token saved successfully", data });
  } catch (error) {
    sendError(res, error, "Unable to save the sub-account token");
  }
}

async function setTargets(req, res) {
  try {
    const data = await ghlService.setTargets(req.workspaceId, req.body || {});
    res.status(200).json({ success: true, message: "GHL lead destinations saved successfully", data });
  } catch (error) {
    sendError(res, error, "Unable to save GHL lead destinations");
  }
}

function sendError(res, error, fallbackMessage) {
  res.status(error.statusCode || 500).json({
    success: false,
    message: error.message || fallbackMessage,
    code: error.code || "GHL_REQUEST_FAILED",
    data: null,
  });
}

module.exports = {
  getConnection,
  saveConnection,
  testConnection,
  saveAgency,
  listLocations,
  setTargets,
  listPipelines,
  saveLocationToken,
};
