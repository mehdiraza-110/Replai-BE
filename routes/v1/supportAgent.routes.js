const express = require('express');
const c = require('../../controllers/supportAgent.controller');

const router = express.Router();

// Mounted behind TicketUser: only signed-in people can use the AI Support Agent.
router.get('/config', c.config);
router.post('/chat', c.chat);

module.exports = router;
