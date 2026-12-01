const db = require('../config/db.config');
const jwtUtil = require('../utils/jwt.util');
const apiTokens = require('../services/settings/apiTokens.service');

// Platform-level access (super admin portal). Independent of the route/role table, and checked against the DB
// so revoking is_super_admin applies immediately. Accepts the browser cookie, or an API token
// (Authorization: Bearer sv_...) created by a super admin, so external tools can read platform data.
const SuperAdminGuard = async (req, res, next) => {
  const token = req.cookies && req.cookies.token;
  const bearer = !token && /^Bearer (sv_\w+)$/.exec(req.get('authorization') || '');
  if (!token && !bearer) return res.status(401).json({ message: 'Unauthorized: No token' });

  try {
    const decoded = bearer ? await apiTokens.resolve(bearer[1]) : jwtUtil.verifyToken(token);
    if (!decoded) return res.status(401).json({ message: 'That API token is not valid or was revoked.' });
    req.viaApiToken = Boolean(bearer);
    // Platform tokens are for reading data into other tools; changes must come from a signed-in browser session.
    if (bearer && !['GET', 'HEAD'].includes(req.method)) {
      return res.status(403).json({ message: 'Super admin API tokens are read-only.' });
    }
    const { rows } = await db.query(
      `SELECT id, is_super_admin FROM users WHERE id = $1 AND COALESCE(is_deleted, FALSE) = FALSE`,
      [decoded.userId],
    );
    if (!rows[0]) return res.status(401).json({ message: 'Invalid or expired token' });
    if (rows[0].is_super_admin !== true) {
      return res.status(403).json({ message: 'Only a super admin can do this.' });
    }
    req.user = { id: rows[0].id, isSuperAdmin: true };
    next();
  } catch (err) {
    console.error('Super admin auth error:', err);
    res.status(401).json({ message: 'Invalid or expired token' });
  }
};

module.exports = SuperAdminGuard;
