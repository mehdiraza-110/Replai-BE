const express = require("express");
const router = express.Router();
const blacked = require("../../services/blackedMailbox.service");

const handle = (fn) => (req, res) => fn(req).then((out) => res.json(out), (error) => res.status(error.statusCode || 500).json({ message: error.statusCode ? error.message : "Something went wrong." }));

router.get("/", handle((req) => blacked.list({ workspaceId: parseInt(req.query.workspaceId, 10) || null, domain: req.query.domain || null, limit: req.query.limit, offset: req.query.offset })));
router.get("/:id", handle((req) => blacked.get(parseInt(req.params.id, 10))));
router.post("/:id/send", handle((req) => blacked.send(parseInt(req.params.id, 10), req.blackedKey.id, req.body || {})));

module.exports = router;
