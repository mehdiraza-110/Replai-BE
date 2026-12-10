const agent = require('../services/supportAgent.service');

const fail = (res, error, fallback) => {
  const code = error.statusCode || 500;
  if (code >= 500 && code !== 503) console.error(fallback, error);
  res.status(code).json({ success: false, message: code >= 500 && code !== 503 ? fallback : error.message, ...(error.code ? { code: error.code } : {}) });
};

module.exports = {
  chat: async (req, res) => {
    try {
      res.json({ success: true, data: await agent.chat(req.ticketUser, req.body || {}) });
    } catch (error) {
      fail(res, error, 'Something went wrong with AI support. Please try again.');
    }
  },
  config: (req, res) => res.json({ success: true, data: { available: agent.available() } }),
};
