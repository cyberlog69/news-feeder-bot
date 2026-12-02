// src/users.js
// Local user accounts for the dashboard: scrypt password hashing, roles,
// lockout after repeated failures, and last-admin protection.

const crypto = require('crypto');
const { promisify } = require('util');
const db = require('./db');

const scrypt = promisify(crypto.scrypt);

const ROLES = ['admin', 'analyst', 'auditor'];
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 200;
const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

const USERNAME_RE = /^[a-zA-Z0-9._-]{3,32}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function normalizeUsername(username) {
  return String(username || '').trim().toLowerCase();
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function assertUsername(username) {
  const value = normalizeUsername(username);
  if (!USERNAME_RE.test(value)) {
    throw new Error('Username must be 3-32 characters using letters, numbers, dot, underscore, or hyphen.');
  }
  return value;
}

function assertEmail(email) {
  const value = normalizeEmail(email);
  if (!value || value.length > 254 || !EMAIL_RE.test(value)) {
    throw new Error('A valid email address is required.');
  }
  return value;
}

function assertPassword(password) {
  const value = String(password || '');
  if (value.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (value.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`Password must be at most ${MAX_PASSWORD_LENGTH} characters.`);
  }
  return value;
}

function assertRole(role) {
  const value = String(role || '').toLowerCase().trim();
  if (!ROLES.includes(value)) {
    throw new Error(`Role must be one of: ${ROLES.join(', ')}.`);
  }
  return value;
}

/** Hash a password as scrypt$N$r$p$salt$hash. */
async function hashPassword(password) {
  const value = String(password || '');
  const salt = crypto.randomBytes(16);
  const N = 16384, r = 8, p = 1, keylen = 64;
  const key = await scrypt(value, salt, keylen, { N, r, p });
  return `scrypt$${N}$${r}$${p}$${salt.toString('base64')}$${Buffer.from(key).toString('base64')}`;
}

/** Verify a password against a stored hash in constant time. */
async function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;

    const N = parseInt(parts[1], 10);
    const r = parseInt(parts[2], 10);
    const p = parseInt(parts[3], 10);
    if (!N || !r || !p || N > 1 << 20 || r > 32 || p > 16) return false;

    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    const actual = Buffer.from(await scrypt(String(password || ''), salt, expected.length, { N, r, p }));
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    username: row.username,
    email: row.email,
    role: row.role,
    active: Boolean(row.active),
    createdAt: row.createdAt || row.created_at || null,
    updatedAt: row.updatedAt || row.updated_at || null,
    lastLoginAt: row.lastLoginAt || row.last_login_at || null,
    failedAttempts: Number(row.failedAttempts ?? row.failed_attempts ?? 0),
    lockedUntil: row.lockedUntil || row.locked_until || null
  };
}

async function createUser({ username, email, password, role = 'analyst' }) {
  const cleanUsername = assertUsername(username);
  const cleanEmail = assertEmail(email);
  const cleanRole = assertRole(role);
  assertPassword(password);

  const existing = db.getUserByIdentifier(cleanUsername) || db.getUserByIdentifier(cleanEmail);
  if (existing) {
    throw new Error('A user with that username or email already exists.');
  }

  const passwordHash = await hashPassword(password);
  const id = db.createUserRecord({
    username: cleanUsername,
    email: cleanEmail,
    passwordHash,
    role: cleanRole
  });
  return publicUser(db.getUserById(id));
}

function listPublicUsers() {
  return db.listUsers().map(publicUser);
}

/**
 * Authenticate by username or email + password.
 * Returns the public user on success, null on any failure.
 */
async function authenticateUser(identifier, password) {
  const user = db.getUserByIdentifier(identifier);

  // Always spend roughly the same time when the user is missing/disabled/locked
  // so responses do not reveal whether an account exists.
  if (!user || !user.active) {
    await hashPassword(password);
    return null;
  }

  const now = Date.now();
  const lockedUntil = user.locked_until ? new Date(user.locked_until).getTime() : 0;
  if (lockedUntil && lockedUntil > now) {
    await hashPassword(password);
    return null;
  }

  const ok = await verifyPassword(password, user.password_hash);
  if (!ok) {
    const previous = lockedUntil && lockedUntil <= now ? 0 : Number(user.failed_attempts || 0);
    const attempts = previous + 1;
    const lock = attempts >= MAX_FAILED_ATTEMPTS
      ? new Date(now + LOCK_MINUTES * 60 * 1000).toISOString()
      : null;
    db.recordLoginFailure(user.id, attempts, lock);
    return null;
  }

  db.recordLoginSuccess(user.id);
  return publicUser(user);
}

async function changePassword(id, password) {
  assertPassword(password);
  const hash = await hashPassword(password);
  if (!db.setUserPasswordHash(id, hash)) throw new Error('User not found.');
}

function setRole(id, role) {
  const cleanRole = assertRole(role);
  const user = publicUser(db.getUserById(id));
  if (!user) throw new Error('User not found.');

  if (user.role === 'admin' && user.active && cleanRole !== 'admin' && db.countActiveAdmins() <= 1) {
    throw new Error('Cannot demote the last active administrator.');
  }
  db.updateUserRole(id, cleanRole);
  return publicUser(db.getUserById(id));
}

function setActive(id, active) {
  const user = publicUser(db.getUserById(id));
  if (!user) throw new Error('User not found.');

  if (!active && user.role === 'admin' && user.active && db.countActiveAdmins() <= 1) {
    throw new Error('Cannot disable the last active administrator.');
  }
  db.setUserActive(id, active);
  return publicUser(db.getUserById(id));
}

function removeUser(id) {
  const user = publicUser(db.getUserById(id));
  if (!user) throw new Error('User not found.');

  if (user.role === 'admin' && user.active && db.countActiveAdmins() <= 1) {
    throw new Error('Cannot delete the last active administrator.');
  }
  db.deleteUserRecord(id);
}

function getUser(id) {
  return publicUser(db.getUserById(id));
}

module.exports = {
  ROLES,
  MIN_PASSWORD_LENGTH,
  MAX_FAILED_ATTEMPTS,
  LOCK_MINUTES,
  hashPassword,
  verifyPassword,
  createUser,
  authenticateUser,
  listPublicUsers,
  getUser,
  changePassword,
  setRole,
  setActive,
  removeUser,
  hasUsers: db.hasUsers
};
