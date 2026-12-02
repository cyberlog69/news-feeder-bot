require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const db = require('../src/db');
const {
  createUser,
  authenticateUser,
  listPublicUsers,
  changePassword,
  setRole,
  setActive,
  removeUser,
  hasUsers
} = require('../src/users');

test('Users - scrypt hashing, login, roles, lockout, and last-admin protection', async () => {
  assert.equal(hasUsers(), false);

  const admin = await createUser({
    username: 'admin1',
    email: 'admin1@example.com',
    password: 'AdminPass1234',
    role: 'admin'
  });
  assert.equal(admin.role, 'admin');
  assert.equal(hasUsers(), true);

  const stored = db.getUserByIdentifier('admin1');
  assert.ok(stored.password_hash.startsWith('scrypt$'));
  assert.notEqual(stored.password_hash, 'AdminPass1234');

  const ok = await authenticateUser('admin1', 'AdminPass1234');
  assert.equal(ok.id, admin.id);
  assert.equal(await authenticateUser('admin1', 'wrong-password'), null);
  assert.equal(await authenticateUser('missing-user', 'whatever'), null);

  const listed = listPublicUsers();
  assert.equal(listed.some((u) => u.username === 'admin1'), true);
  assert.equal(JSON.stringify(listed).includes('password_hash'), false);

  // Cannot remove/demote/disable the last active admin.
  assert.throws(() => setRole(admin.id, 'analyst'), /last active administrator/);
  assert.throws(() => setActive(admin.id, false), /last active administrator/);
  assert.throws(() => removeUser(admin.id), /last active administrator/);

  const admin2 = await createUser({
    username: 'admin2',
    email: 'admin2@example.com',
    password: 'AdminPass5678',
    role: 'admin'
  });

  const demoted = setRole(admin.id, 'analyst');
  assert.equal(demoted.role, 'analyst');

  await changePassword(admin2.id, 'NewAdminPass9012');
  assert.equal(await authenticateUser('admin2', 'AdminPass5678'), null);
  assert.equal((await authenticateUser('admin2', 'NewAdminPass9012')).id, admin2.id);

  // Lockout after five failures.
  const lockme = await createUser({
    username: 'lockme',
    email: 'lockme@example.com',
    password: 'LockPass12345',
    role: 'analyst'
  });
  for (let i = 0; i < 5; i++) {
    assert.equal(await authenticateUser('lockme', 'bad-password'), null);
  }
  assert.equal(await authenticateUser('lockme', 'LockPass12345'), null);
  const locked = db.getUserById(lockme.id);
  assert.ok(locked.lockedUntil);
  assert.ok(locked.failedAttempts >= 5);

  // Disabled users cannot log in.
  const disabled = await createUser({
    username: 'disabled1',
    email: 'disabled1@example.com',
    password: 'DisabledPass123',
    role: 'auditor'
  });
  setActive(disabled.id, false);
  assert.equal(await authenticateUser('disabled1', 'DisabledPass123'), null);

  // Duplicate username/email is rejected.
  await assert.rejects(
    createUser({
      username: 'admin2',
      email: 'different@example.com',
      password: 'AnotherPass123',
      role: 'analyst'
    }),
    /already exists/
  );
});
