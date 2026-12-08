#!/usr/bin/env node
// Usage (inside the container: docker compose exec kanban node cli.js ...):
//   node cli.js add-user <name>      create a user and print their join string
//   node cli.js list-users           list users with their roles and projects
//   node cli.js set-role <id> <owner|host|user>
//   node cli.js remove-user <id>     disable a user (their token stops working)
//   node cli.js rename-user <id> <name>
//   node cli.js list-boards          list boards
//   node cli.js client-logs [hours] [user name]   errors reported by plugins (default 72h)
//   node cli.js transports [plain|https|unknown]  devices and how they last connected
//                                    (plain = straight to http://<ip>:8787, unencrypted)
import { addToGeneral, createUser, deviceTransports, disableUser, listClientLogs, listUsers, openDb, renameUser, setUserRole } from './db.js';

const DATA_DIR = process.env.DATA_DIR || './data';
const PORT = Number(process.env.PORT || 8787);
const PUBLIC_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

const [cmd, ...args] = process.argv.slice(2);
const db = openDb(DATA_DIR);

switch (cmd) {
  case 'add-user': {
    const name = args.join(' ').trim();
    if (!name) die('usage: add-user <name>');
    try {
      const u = createUser(db, name);
      addToGeneral(db, u.id);
      console.log(`created user ${u.name} (${u.id})`);
      console.log(`join string (paste into Obsidian > Kanban settings > Team):`);
      console.log(`${PUBLIC_URL}/#${u.token}`);
    } catch (e) {
      die(/UNIQUE/.test(String(e.message)) ? `a user named "${name}" already exists` : e.message);
    }
    break;
  }
  case 'list-users': {
    const projects = new Map(db.prepare('SELECT id, name FROM projects').all().map((p) => [p.id, p.name]));
    for (const u of listUsers(db)) {
      const mine = db.prepare('SELECT project_id FROM project_members WHERE user_id = ?').all(u.id);
      console.log(`${u.id}\t${u.name}\t${u.role}\t${mine.map((m) => projects.get(m.project_id)).join(', ')}`);
    }
    break;
  }
  case 'set-role': {
    const [id, role] = args;
    if (!id || !['owner', 'host', 'user'].includes(role)) die('usage: set-role <id> <owner|host|user>');
    console.log(setUserRole(db, id, role) ? `${id} is now ${role}` : 'no such user');
    break;
  }
  case 'remove-user': {
    const id = args[0];
    if (!id) die('usage: remove-user <id>');
    console.log(disableUser(db, id) ? 'disabled' : 'no such user');
    break;
  }
  case 'rename-user': {
    const [id, ...rest] = args;
    const name = rest.join(' ').trim();
    if (!id || !name) die('usage: rename-user <id> <new name>');
    console.log(renameUser(db, id, name) ? 'renamed' : 'no such user');
    break;
  }
  case 'list-boards':
    for (const b of db.prepare('SELECT id, name, version FROM boards ORDER BY name').all())
      console.log(`${b.id}\t${b.name}\tv${b.version}`);
    break;
  case 'client-logs': {
    const hours = Number(args[0] || 72);
    const name = args.slice(1).join(' ').trim();
    const user = name ? listUsers(db).find((u) => u.name.toLowerCase() === name.toLowerCase()) : null;
    if (name && !user) die(`no user named "${name}"`);
    const logs = listClientLogs(db, { since: Date.now() - hours * 3600 * 1000, userId: user?.id ?? null, limit: 500 });
    if (!logs.length) console.log(`no client errors in the last ${hours}h`);
    for (const l of logs.reverse()) {
      const m = l.meta || {};
      console.log(
        `\n=== ${new Date(l.ts).toISOString()}  ${l.user_name || l.user_id}  v${m.pluginVersion || '?'}  ${m.platform || ''}  [${l.level}] ${l.context}${l.count > 1 ? `  x${l.count}` : ''}`
      );
      console.log(l.message);
      if (l.stack) console.log(l.stack.split('\n').slice(0, 12).join('\n'));
      const extra = { ...m };
      delete extra.pluginVersion;
      delete extra.platform;
      if (Object.keys(extra).length) console.log('meta:', JSON.stringify(extra));
    }
    break;
  }
  case 'transports': {
    const only = args[0];
    if (only && !['plain', 'https', 'unknown'].includes(only)) die('usage: transports [plain|https|unknown]');
    const when = (t) => (t ? new Date(t).toISOString().slice(0, 16).replace('T', ' ') : '-');
    const rows = deviceTransports(db).filter((d) => !only || (only === 'unknown' ? !d.lastTransport : d.lastTransport === only));
    const count = (t) => deviceTransports(db).filter((d) => (t ? d.lastTransport === t : !d.lastTransport)).length;
    for (const d of rows)
      console.log(`${(d.lastTransport || 'unknown').padEnd(7)}\t${d.userName}\t${d.name}${d.kind === 'ai' ? ' (AI key)' : ''}\t${d.platform || '?'}\tseen ${when(d.lastSeen)}\ttransport at ${when(d.lastTransportAt)}`);
    console.log(`total: https ${count('https')}, plain ${count('plain')}, unknown ${count(null)} (unknown = not seen since tracking started)`);
    break;
  }
  default:
    die('commands: transports [plain|https|unknown] | add-user <name> | list-users | set-role <id> <role> | rename-user <id> <name> | remove-user <id> | list-boards | client-logs [hours] [user]');
}

db.close();

function die(msg) {
  console.error(msg);
  process.exit(1);
}
