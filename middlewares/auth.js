// middlewares/auth.js
const jwt = require('jsonwebtoken');
const ApiError = require('../utils/ApiError');
const presence = require('../utils/presence');
const { ACCESS_COOKIE, REFRESH_COOKIE, readCookie, clearAuthCookies } = require('../utils/authCookies');
const allowedOrigins = require('../utils/allowedOrigins');

function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const bearerToken = header.startsWith('Bearer ') ? header.slice(7) : null;
  const token = bearerToken || readCookie(req, ACCESS_COOKIE);
  if (!token) throw ApiError.unauthorized('Token manquant');

  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.user = payload; // { id_admin, role, email }
    presence.touch(payload.id_admin);
    next();
  } catch (err) {
    clearAuthCookies(res);
    throw ApiError.unauthorized('Token invalide ou expiré');
  }
}

function requireTrustedOrigin(req, res, next) {
  const isMutation = !['GET', 'HEAD', 'OPTIONS'].includes(req.method);
  const hasAuthCookie = readCookie(req, ACCESS_COOKIE) || readCookie(req, REFRESH_COOKIE);
  if (!isMutation || !hasAuthCookie) return next();

  const origin = req.get('origin');
  if (!origin || !allowedOrigins.includes(origin)) {
    throw ApiError.forbidden('Origine non autorisée');
  }
  return next();
}

// Usage: requireRole('admin', 'manager')
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) throw ApiError.unauthorized();
    const userRole = String(req.user.role || '').trim().toLowerCase();
    const allowedRoles = roles.map((role) => String(role).trim().toLowerCase());
    const isSuperAdmin = ['super_admin', 'superadmin', 'super admin'].includes(userRole);
    if (!allowedRoles.includes(userRole) && !(isSuperAdmin && allowedRoles.includes('admin'))) {
      throw ApiError.forbidden(`Rôle insuffisant (requis: ${roles.join(', ')})`);
    }
    next();
  };
}

module.exports = { requireAuth, requireRole, requireTrustedOrigin };
