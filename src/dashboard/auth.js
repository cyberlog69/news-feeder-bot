// src/dashboard/auth.js
// Request-level authentication for the dashboard:
// Authorization: Bearer <token> or a signed HttpOnly session cookie.

const {
  identifyToken,
  roleSatisfies,
  hasConfiguredTokens
} = require('../security-guard');
const { verifySessionData, parseCookies, COOKIE_NAME, getCookieName } = require('../session');
const { hasUsers, getUserById } = require('../db');
const { recordAuditEvent } = require('../audit-logger');

/** Extract a bearer token from the Authorization header. */
function providedToken(req) {
  const header = req.headers['authorization'] || '';
  return String(header).replace(/^Bearer\s+/i, '').trim();
}

/** Determine the requester identity from a bearer token or session cookie. */
function requestIdentity(req) {
  const token = providedToken(req);
  if (token) {
    const role = identifyToken(token);
    if (role) return { role, userId: null, username: 'token' };
  }

  const cookies = parseCookies(req.headers.cookie);
  // Accept the legacy cookie name during the transition to __Host- cookies.
  const data = verifySessionData(cookies[getCookieName()] || cookies[COOKIE_NAME]);
  if (!data) return null;

  // Re-check the account on every request so disabling a user or changing a
  // role takes effect immediately, not when the 12-hour cookie expires.
  if (data.userId != null) {
    const user = getUserById(data.userId);
    if (!user || !user.active) return null;
    return { role: user.role, userId: user.id, username: user.username };
  }

  return data;
}

/** Determine the requester role from a bearer token or session cookie. */
function requestRole(req) {
  const identity = requestIdentity(req);
  return identity ? identity.role : null;
}

/**
 * Is this request authorized for the required role?
 * With no tokens and no users, development stays open and production fails
 * closed. With users, a valid session is always required.
 */
function isAuthorized(req, requiredRole = 'analyst') {
  if (!hasConfiguredTokens() && !hasUsers()) {
    return process.env.NODE_ENV !== 'production';
  }
  return roleSatisfies(requestRole(req), requiredRole);
}

/** Record a SIEM audit event for a failed authentication attempt. */
function recordAuthFailure(endpoint, tokenProvided, clientIp) {
  try {
    recordAuditEvent({
      type: 'AUTH_FAILURE',
      name: 'Unauthorized API access attempt',
      severity: 'high',
      actor: 'unknown',
      details: `Endpoint=${endpoint} IP=${clientIp} TokenProvided=${tokenProvided ? 'yes' : 'no'}`,
      ip: clientIp
    });
  } catch {
    // audit logging must never break the request path
  }
}

/** Authorize and audit failures (used by every protected route). */
function isTokenValid(req, requiredRole = 'analyst', clientIp = null) {
  const ok = isAuthorized(req, requiredRole);
  if (!ok) {
    recordAuthFailure(
      req.url,
      Boolean(providedToken(req)),
      clientIp || req.socket?.remoteAddress || '127.0.0.1'
    );
  }
  return ok;
}

module.exports = {
  providedToken,
  requestIdentity,
  requestRole,
  isAuthorized,
  isTokenValid,
  recordAuthFailure
};
