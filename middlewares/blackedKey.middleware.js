const blacked = require("../services/blackedMailbox.service");

// Guards the backend-only blacked-mailbox API. Not a user session: a secret key in the X-Blacked-Key header. Anything that is not a
// valid key gets the same 404 a route that does not exist would give, so the endpoint does not advertise itself.
module.exports = async function BlackedKey(req, res, next) {
  try {
    const key = await blacked.resolveKey(req.get("x-blacked-key"));
    if (!key) return res.status(404).json({ message: "Not found" });
    req.blackedKey = key;
    next();
  } catch (error) {
    res.status(404).json({ message: "Not found" });
  }
};
