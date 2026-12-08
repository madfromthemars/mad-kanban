// Owner-only board delete, and per-device transport tracking (https via the proxy vs plain).
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';

const ADMIN = 'test-admin';
const servers = [];

async function startServer(env, publicDir) {
  const port = 19300 + Math.floor(Math.random() * 600);
  const dataDir = mkdtempSync(path.join(tmpdir(), 'kanban-sec-'));
  const proc = spawn(process.execPath, ['index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(port), DATA_DIR: dataDir, ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: '', ...(publicDir ? { PUBLIC_DIR: publicDir } : {}), ...env },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => String(d).includes('listening') && resolve());
    proc.on('exit', (c) => reject(new Error('server exited ' + c)));
  });
  // Give the proxy lookup a moment.
  await new Promise((r) => setTimeout(r, 200));
  const s = { port, dataDir, proc, base: `http://127.0.0.1:${port}` };
  servers.push(s);
  s.api = async (method, p, body, token, headers = {}) => {
    const res = await fetch(s.base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, json: await res.json() };
  };
  return s;
}

const tokenOf = (join) => join.split('#')[1];

after(() => {
  for (const s of servers) {
    s.proc.kill();
    rmSync(s.dataDir, { recursive: true, force: true });
  }
});

let S; // server that trusts 127.0.0.1 as its proxy
before(async () => {
  S = await startServer({ TRUSTED_PROXY: '127.0.0.1' });
});

async function team(s) {
  const owner = (await s.api('POST', '/api/admin/users', { name: 'Owner' }, ADMIN)).json;
  const ownerKey = (await s.api('POST', '/api/me/devices', { name: 'Owner Mac', platform: 'mac' }, owner.token)).json.token;
  const projectIds = (await s.api('GET', '/api/team', null, ownerKey)).json.projects.map((p) => p.id);
  const mk = async (name, role) => {
    const r = await s.api('POST', '/api/team/users', { name, role, projectIds }, ownerKey);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    const tok = tokenOf(r.json.join);
    const key = (await s.api('POST', '/api/me/devices', { name: `${name} laptop`, platform: 'windows' }, tok)).json;
    return { id: r.json.user.id, token: tok, key: key.token, deviceId: key.device.id };
  };
  return { owner: { ...owner, key: ownerKey }, host: await mk('Hana', 'host'), user: await mk('Umar', 'user') };
}

test('only the owner can delete a board', async () => {
  const { owner, host, user } = await team(S);
  const board = (await S.api('POST', '/api/boards', { name: 'Shared' }, host.key)).json.board;
  const id = board.board.id;
  await S.api('POST', `/api/boards/${id}/join`, null, user.key);
  const lane = board.lanes.find((l) => l.title === 'To Do').id;
  const r = await S.api('POST', `/api/boards/${id}/ops`, { ops: [{ type: 'card.create', id: 'secaaaaaa1', laneId: lane, content: 'Keep me' }] }, host.key);
  assert.equal(r.json.ok, true, JSON.stringify(r.json));

  // A plain member, the host who created it, and a non-member: all 403, nothing removed.
  assert.equal((await S.api('DELETE', `/api/boards/${id}`, null, user.key)).status, 403);
  assert.equal((await S.api('DELETE', `/api/boards/${id}`, null, host.key)).status, 403);
  const other = await S.api('POST', '/api/admin/users', { name: 'Outsider' }, ADMIN);
  const del = await S.api('DELETE', `/api/boards/${id}`, null, other.json.token);
  assert.equal(del.status, 403);
  assert.match(del.json.error, /only the owner/);
  const snap = (await S.api('GET', `/api/boards/${id}`, null, host.key)).json.board;
  assert.ok(snap.cards.some((c) => c.id === 'secaaaaaa1'), 'card survived');

  assert.equal((await S.api('DELETE', '/api/boards/nosuchbrd', null, owner.key)).status, 404);
  // The owner can, even without joining the board.
  assert.equal((await S.api('DELETE', `/api/boards/${id}`, null, owner.key)).status, 200);
  assert.equal((await S.api('GET', `/api/boards/${id}`, null, host.key)).status, 404);
});

test('records how each device last connected; only the owner sees it', async () => {
  const s = await startServer({ TRUSTED_PROXY: '127.0.0.1' });
  const { owner, host, user } = await team(s);
  const viaProxy = { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'kanban.example' };

  // Straight to the port: plain.
  assert.equal((await s.api('GET', '/api/me', null, user.key)).status, 200);
  let all = (await s.api('GET', '/api/team/devices', null, owner.key)).json.devices;
  let d = all.find((x) => x.id === user.deviceId);
  assert.equal(d.lastTransport, 'plain');
  assert.ok(d.lastTransportAt > 0);

  // Through the proxy: https (changes are written right away).
  assert.equal((await s.api('GET', '/api/me', null, user.key, viaProxy)).status, 200);
  d = (await s.api('GET', `/api/team/users/${user.id}/devices`, null, owner.key)).json.devices.find((x) => x.id === user.deviceId);
  assert.equal(d.lastTransport, 'https');

  // X-Forwarded-Proto: http through the proxy is not https.
  await s.api('GET', '/api/me', null, user.key, { 'X-Forwarded-Proto': 'http' });
  d = (await s.api('GET', '/api/team/devices', null, owner.key)).json.devices.find((x) => x.id === user.deviceId);
  assert.equal(d.lastTransport, 'plain');

  // The live connection counts too.
  const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws?token=${host.key}`, { headers: viaProxy });
  await new Promise((resolve, reject) => {
    ws.on('message', resolve);
    ws.on('error', reject);
  });
  ws.close();
  d = (await s.api('GET', '/api/team/devices', null, owner.key)).json.devices.find((x) => x.id === host.deviceId);
  assert.equal(d.lastTransport, 'https');
  assert.equal(d.userName, 'Hana');

  // Filter for the migration watch.
  const plain = (await s.api('GET', '/api/team/devices?transport=plain', null, owner.key)).json.devices;
  assert.ok(plain.every((x) => x.lastTransport === 'plain'));
  assert.ok(plain.some((x) => x.id === user.deviceId));

  // Hosts and users: 403 on the overview, and no transport fields in their device lists.
  assert.equal((await s.api('GET', '/api/team/devices', null, host.key)).status, 403);
  assert.equal((await s.api('GET', '/api/team/devices', null, user.key)).status, 403);
  const hostView = (await s.api('GET', `/api/team/users/${user.id}/devices`, null, host.key)).json.devices;
  assert.ok(hostView.length > 0);
  assert.ok(hostView.every((x) => !('lastTransport' in x) && !('lastTransportAt' in x)));
  const mine = (await s.api('GET', '/api/me/devices', null, user.key)).json.devices;
  assert.ok(mine.every((x) => !('lastTransport' in x)));
  // The owner's own list has them.
  const ownerMine = (await s.api('GET', '/api/me/devices', null, owner.key)).json.devices;
  assert.ok(ownerMine.every((x) => 'lastTransport' in x));

  // No IP addresses are stored anywhere in the devices table.
  const db = new DatabaseSync(path.join(s.dataDir, 'kanban.db'), { readOnly: true });
  const rows = db.prepare('SELECT * FROM devices').all();
  db.close();
  for (const r of rows) for (const v of Object.values(r)) assert.doesNotMatch(String(v), /\b\d{1,3}(\.\d{1,3}){3}\b|::1/);
});

test('forwarded headers from someone who is not the proxy count as plain', async () => {
  const s = await startServer({ TRUSTED_PROXY: '10.255.255.1' });
  const { owner, user } = await team(s);
  await s.api('GET', '/api/me', null, user.key, { 'X-Forwarded-Proto': 'https', 'X-Forwarded-Host': 'kanban.example' });
  const d = (await s.api('GET', '/api/team/devices', null, owner.key)).json.devices.find((x) => x.id === user.deviceId);
  assert.equal(d.lastTransport, 'plain');
});

test('no TRUSTED_PROXY: everything is plain; migration is additive on an old database', async () => {
  const s = await startServer({ TRUSTED_PROXY: '' });
  const { owner, user } = await team(s);
  await s.api('GET', '/api/me', null, user.key, { 'X-Forwarded-Proto': 'https' });
  const d = (await s.api('GET', '/api/team/devices', null, owner.key)).json.devices.find((x) => x.id === user.deviceId);
  assert.equal(d.lastTransport, 'plain');

  // Drop the new columns (an old database), restart: they come back, rows and keys untouched.
  s.proc.kill();
  await new Promise((r) => s.proc.on('exit', r));
  const file = path.join(s.dataDir, 'kanban.db');
  let db = new DatabaseSync(file);
  db.exec('ALTER TABLE devices DROP COLUMN last_transport; ALTER TABLE devices DROP COLUMN last_transport_at;');
  const before = db.prepare('SELECT id, token_hash FROM devices ORDER BY id').all();
  db.close();
  const proc = spawn(process.execPath, ['index.js'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    env: { ...process.env, PORT: String(s.port), DATA_DIR: s.dataDir, ADMIN_TOKEN: ADMIN, TELEGRAM_BOT_TOKEN: '' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  s.proc = proc;
  await new Promise((resolve) => proc.stdout.on('data', (x) => String(x).includes('listening') && resolve()));
  assert.equal((await s.api('GET', '/api/me', null, user.key)).status, 200, 'old key still works');
  db = new DatabaseSync(file, { readOnly: true });
  const cols = db.prepare('PRAGMA table_info(devices)').all().map((c) => c.name);
  const afterRows = db.prepare('SELECT id, token_hash FROM devices ORDER BY id').all();
  db.close();
  assert.ok(cols.includes('last_transport') && cols.includes('last_transport_at'));
  assert.deepEqual(afterRows.map((r) => ({ ...r })), before.map((r) => ({ ...r })));
  assert.equal((await s.api('GET', '/api/team/devices', null, owner.key)).status, 200);
});

test('serves the signed release files next to the plugin', async () => {
  const pub = mkdtempSync(path.join(tmpdir(), 'kanban-pub-'));
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(path.join(pub, 'plugin'));
  writeFileSync(path.join(pub, 'plugin', 'release.json'), '{"version":"9.9.9"}');
  writeFileSync(path.join(pub, 'plugin', 'release.json.sig'), 'c2ln\n');
  const s = await startServer({}, pub);
  let r = await fetch(`${s.base}/plugin/release.json`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), '{"version":"9.9.9"}');
  r = await fetch(`${s.base}/plugin/release.json.sig`);
  assert.equal(r.status, 200);
  assert.equal(await r.text(), 'c2ln\n');
  assert.equal((await fetch(`${s.base}/plugin/other.json`)).status, 404);
  rmSync(pub, { recursive: true, force: true });
});
