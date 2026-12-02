#!/usr/bin/env node
// scripts/manage-users.js
// Bootstrap and manage dashboard users from the server.
//
// Usage:
//   node scripts/manage-users.js add --username admin --email you@example.com --role admin
//   node scripts/manage-users.js list
//   node scripts/manage-users.js role --user admin --role analyst
//   node scripts/manage-users.js passwd --user admin
//   node scripts/manage-users.js disable --user admin
//   node scripts/manage-users.js enable --user admin
//   node scripts/manage-users.js delete --user admin --yes

require('dotenv').config({ quiet: true });

const readline = require('readline');
const db = require('../src/db');
const {
  createUser,
  listPublicUsers,
  changePassword,
  setRole,
  setActive,
  removeUser,
  ROLES
} = require('../src/users');

function parseArgs(argv) {
  const command = argv[0];
  const flags = {};
  const positional = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command, flags, positional };
}

function usage() {
  console.log(`
News Feeder Bot - user management

  node scripts/manage-users.js add --username <name> --email <email> [--role admin|analyst|auditor]
  node scripts/manage-users.js list
  node scripts/manage-users.js role --user <name|email> --role <role>
  node scripts/manage-users.js passwd --user <name|email>
  node scripts/manage-users.js disable --user <name|email>
  node scripts/manage-users.js enable --user <name|email>
  node scripts/manage-users.js delete --user <name|email> [--yes]

Roles: admin > analyst > auditor
`);
}

function findUser(identifier) {
  if (!identifier) throw new Error('Provide --user <username|email>.');
  const user = db.getUserByIdentifier(identifier);
  if (!user) throw new Error(`User not found: ${identifier}`);
  return user;
}

function promptVisible(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

/** Read a password without echoing it (TTY only; falls back to visible input). */
function promptHidden(question) {
  if (!process.stdin.isTTY) return promptVisible(question);

  return new Promise((resolve) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    let input = '';
    stdout.write(question);
    stdin.resume();
    stdin.setRawMode(true);

    const onData = (chunk) => {
      const text = chunk.toString();
      if (text === '\u0003') {
        stdin.setRawMode(false);
        stdin.pause();
        stdout.write('\n');
        process.exit(130);
      }
      if (text === '\r' || text === '\n' || text === '\u0004') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.removeListener('data', onData);
        stdout.write('\n');
        resolve(input);
        return;
      }
      if (text === '\u007f' || text === '\b') {
        input = input.slice(0, -1);
        return;
      }
      input += text;
    };

    stdin.on('data', onData);
  });
}

async function readPassword(flags) {
  if (flags.password && flags.password !== true) return String(flags.password);
  if (process.env.NEWSBOT_USER_PASSWORD) return process.env.NEWSBOT_USER_PASSWORD;

  const first = await promptHidden('Password (min 12 chars): ');
  const second = await promptHidden('Confirm password: ');
  if (first !== second) throw new Error('Passwords do not match.');
  return first;
}

function printUsers() {
  const users = listPublicUsers();
  if (users.length === 0) {
    console.log('No users. Create one with:');
    console.log('  node scripts/manage-users.js add --username admin --email you@example.com --role admin');
    return;
  }

  const rows = users.map((u) => ({
    id: u.id,
    username: u.username,
    email: u.email,
    role: u.role,
    active: u.active ? 'yes' : 'no',
    lastLogin: u.lastLoginAt || '-'
  }));
  console.table(rows);
}

async function main() {
  const { command, flags, positional } = parseArgs(process.argv.slice(2));

  switch (command) {
    case 'add':
    case 'create': {
      const password = await readPassword(flags);
      const user = await createUser({
        username: flags.username,
        email: flags.email,
        password,
        role: flags.role || 'analyst'
      });
      console.log(`Created ${user.role} user "${user.username}" (${user.email}).`);
      break;
    }

    case 'list':
      printUsers();
      break;

    case 'role': {
      const user = findUser(flags.user || positional[0]);
      const role = flags.role || positional[1];
      const updated = setRole(user.id, role);
      console.log(`Updated ${updated.username} to role "${updated.role}".`);
      break;
    }

    case 'passwd':
    case 'password': {
      const user = findUser(flags.user || positional[0]);
      const password = await readPassword(flags);
      await changePassword(user.id, password);
      console.log(`Password updated for "${user.username}".`);
      break;
    }

    case 'disable': {
      const user = findUser(flags.user || positional[0]);
      setActive(user.id, false);
      console.log(`Disabled "${user.username}".`);
      break;
    }

    case 'enable': {
      const user = findUser(flags.user || positional[0]);
      setActive(user.id, true);
      console.log(`Enabled "${user.username}".`);
      break;
    }

    case 'delete': {
      const user = findUser(flags.user || positional[0]);
      if (!flags.yes) {
        const answer = await promptVisible(`Delete "${user.username}" permanently? [y/N] `);
        if (!/^y(es)?$/i.test(answer.trim())) {
          console.log('Cancelled.');
          return;
        }
      }
      removeUser(user.id);
      console.log(`Deleted "${user.username}".`);
      break;
    }

    case 'help':
    case '--help':
    case '-h':
    case undefined:
      usage();
      break;

    default:
      console.error(`Unknown command: ${command}`);
      usage();
      process.exitCode = 1;
  }

  console.log(`\nRoles: ${ROLES.join(' > ')}`);
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exitCode = 1;
});
