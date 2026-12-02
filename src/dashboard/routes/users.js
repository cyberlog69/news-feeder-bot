// src/dashboard/routes/users.js
// Admin-only user management API.

const { isTokenValid, requestIdentity } = require('../auth');
const {
  createUser,
  listPublicUsers,
  getUser,
  changePassword,
  setRole,
  setActive,
  removeUser,
  ROLES
} = require('../../users');
const { recordAuditEvent } = require('../../audit-logger');

function readJson(req, maxBytes = 100000) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => {
      if (body.length < maxBytes) body += chunk.toString().slice(0, maxBytes);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

function send(res, secureHeaders, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...secureHeaders() });
  res.end(JSON.stringify(payload));
}

async function handleUserRoutes({ req, res, url, secureHeaders, clientIp }) {
  if (!url.startsWith('/api/users')) return false;

  if (!isTokenValid(req, 'admin')) {
    send(res, secureHeaders, 401, { error: 'Unauthorized: admin role required' });
    return true;
  }

  if (url === '/api/users' && req.method === 'GET') {
    try {
      send(res, secureHeaders, 200, { roles: ROLES, users: listPublicUsers() });
    } catch (err) {
      send(res, secureHeaders, 500, { error: 'Could not list users' });
    }
    return true;
  }

  if (url === '/api/users' && req.method === 'POST') {
    const body = await readJson(req);
    if (!body) {
      send(res, secureHeaders, 400, { error: 'Invalid JSON body' });
      return true;
    }
    try {
      const user = await createUser({
        username: body.username,
        email: body.email,
        password: body.password,
        role: body.role || 'analyst'
      });
      recordAuditEvent({
        type: 'USER_MANAGEMENT',
        name: 'User created',
        severity: 'medium',
        actor: requestIdentity(req)?.username || 'admin',
        details: `User=${user.username} Role=${user.role}`,
        ip: clientIp
      });
      send(res, secureHeaders, 201, { user });
    } catch (err) {
      send(res, secureHeaders, 400, { error: err.message });
    }
    return true;
  }

  const match = url.match(/^\/api\/users\/(\d+)$/);
  if (match) {
    const id = Number(match[1]);
    const target = getUser(id);
    if (!target) {
      send(res, secureHeaders, 404, { error: 'User not found' });
      return true;
    }

    if (req.method === 'PATCH') {
      const body = await readJson(req);
      if (!body) {
        send(res, secureHeaders, 400, { error: 'Invalid JSON body' });
        return true;
      }
      try {
        if (body.role !== undefined) setRole(id, body.role);
        if (body.active !== undefined) {
          const active = body.active === true || body.active === 1 || body.active === 'true';
          setActive(id, active);
        }
        if (body.password !== undefined) await changePassword(id, body.password);
        const user = getUser(id);
        recordAuditEvent({
          type: 'USER_MANAGEMENT',
          name: 'User updated',
          severity: 'medium',
          actor: requestIdentity(req)?.username || 'admin',
          details: `User=${user.username} Role=${user.role} Active=${user.active}`,
          ip: clientIp
        });
        send(res, secureHeaders, 200, { user });
      } catch (err) {
        send(res, secureHeaders, 400, { error: err.message });
      }
      return true;
    }

    if (req.method === 'DELETE') {
      const identity = requestIdentity(req);
      if (identity?.userId === id) {
        send(res, secureHeaders, 400, { error: 'You cannot delete your own account.' });
        return true;
      }
      try {
        removeUser(id);
        recordAuditEvent({
          type: 'USER_MANAGEMENT',
          name: 'User deleted',
          severity: 'medium',
          actor: identity?.username || 'admin',
          details: `User=${target.username}`,
          ip: clientIp
        });
        send(res, secureHeaders, 200, { success: true });
      } catch (err) {
        send(res, secureHeaders, 400, { error: err.message });
      }
      return true;
    }
  }

  send(res, secureHeaders, 405, { error: 'Method not allowed' });
  return true;
}

module.exports = { handleUserRoutes };
