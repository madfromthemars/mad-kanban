// End-to-end check of the security changes against a SCRATCH server (never production):
//   - a client saved with a plain address moves to an "https-like" second address
//     (a local proxy that adds X-Forwarded-Proto/Host, trusted via TRUSTED_PROXY=127.0.0.1)
//     only when that address answers and takes its key; the server then records 'https';
//   - the real PluginUpdater installs a signed release and refuses a tampered one.
// It runs the plugin's real modules (relocation.ts, PluginUpdater.ts, releaseVerify.ts) in
// Node with a fetch-based `requestUrl`; it does not drive the Obsidian app itself.
//
//   npm run build && node scripts/sign-release.mjs …  (the script does this itself)
//   esbuild test/e2eSecurity.ts --bundle --platform=node --format=esm --outfile=test/.out/e2eSecurity.mjs \
//     --alias:obsidian=./test/obsidian-fetch-stub.js --tsconfig=tsconfig.json && node test/.out/e2eSecurity.mjs
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { notices } from 'obsidian';

import { PluginUpdater } from '../src/team/PluginUpdater';
import { checkHttpsMove, httpsMoveTarget } from '../src/team/relocation';

let fails = 0;
const ok = (c: any, m: string) => {
  console.log((c ? 'ok   ' : 'FAIL ') + m);
  if (!c) fails++;
};
const ROOT = process.cwd();
const scratch = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), 'mk-e2e-'));
const A = 18900 + Math.floor(Math.random() * 50);
const B = A + 100;
const PLAIN = `http://127.0.0.1:${A}`;
const SECURE = `http://127.0.0.1:${B}`; // stands in for https://kanban.… (the proxy adds the headers Caddy adds)
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');

async function api(base: string, method: string, p: string, token?: string, body?: unknown) {
  const res = await fetch(base + p, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch((): null => null) };
}
const get = async (url: string, token?: string) => {
  try {
    const u = new URL(url);
    return await api(u.origin, 'GET', u.pathname + u.search, token);
  } catch (e) {
    throw new Error(`network: ${(e as Error).message}`);
  }
};

function startProxy(): Promise<http.Server> {
  const srv = http.createServer((req, res) => {
    const up = http.request(
      {
        host: '127.0.0.1',
        port: A,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'kanban.test',
        },
      },
      (r) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      }
    );
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  return new Promise((r) => srv.listen(B, '127.0.0.1', () => r(srv)));
}

(async () => {
  // ---- scratch server with a signed release in its public dir ----
  const pub = path.join(scratch, 'public', 'plugin');
  fs.mkdirSync(pub, { recursive: true });
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
  manifest.version = '2.1.68';
  fs.writeFileSync(path.join(pub, 'manifest.json'), JSON.stringify(manifest, null, '\t') + '\n');
  fs.copyFileSync(path.join(ROOT, 'main.js'), path.join(pub, 'main.js'));
  fs.copyFileSync(path.join(ROOT, 'styles.css'), path.join(pub, 'styles.css'));
  console.log(
    execFileSync('node', ['scripts/sign-release.mjs', 'sign', pub], { encoding: 'utf8' }).trim()
  );
  console.log(
    execFileSync('node', ['scripts/sign-release.mjs', 'verify', pub, path.join(ROOT, 'main.js')], {
      encoding: 'utf8',
    }).trim()
  );

  const server = spawn(process.execPath, ['index.js'], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      PORT: String(A),
      DATA_DIR: path.join(scratch, 'data'),
      ADMIN_TOKEN: 'x',
      PUBLIC_URL: SECURE,
      PUBLIC_DIR: path.join(scratch, 'public'),
      TRUSTED_PROXY: '127.0.0.1',
      TELEGRAM_BOT_TOKEN: '',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((r) =>
    server.stdout!.on('data', (d) => String(d).includes('listening') && r())
  );
  let proxy: http.Server | null = null;
  try {
    const owner = (await api(PLAIN, 'POST', '/api/admin/users', 'x', { name: 'Owner' })).json;
    const ownerKey = (
      await api(PLAIN, 'POST', '/api/me/devices', owner.token, {
        name: 'Owner Mac',
        platform: 'mac',
      })
    ).json.token;
    const pid = (await api(PLAIN, 'GET', '/api/team', ownerKey)).json.projects[0].id;
    const made = (
      await api(PLAIN, 'POST', '/api/team/users', ownerKey, {
        name: 'Teammate',
        role: 'user',
        projectIds: [pid],
      })
    ).json;
    ok(
      made.join.startsWith(`${SECURE}/#`),
      `new join link uses PUBLIC_URL only: ${made.join.replace(/#.*/, '#…')}`
    );
    const dev = (
      await api(PLAIN, 'POST', '/api/me/devices', made.join.split('#')[1], {
        name: 'Teammate PC',
        platform: 'windows',
      })
    ).json;
    const pairing = (await api(PLAIN, 'POST', '/api/me/pairing', dev.token)).json;
    ok(
      String(pairing.link).startsWith(`${SECURE}/pair#`),
      'pairing/QR link uses PUBLIC_URL even when asked over the plain address'
    );

    // The teammate's plugin is saved with the plain address.
    const settings: Record<string, any> = {
      'team-server-url': `${PLAIN}/`,
      'team-token': dev.token,
    };
    const moves = { [PLAIN]: SECURE };
    const transport = async () =>
      (await api(PLAIN, 'GET', '/api/team/devices', ownerKey)).json.devices.find(
        (d: any) => d.id === dev.device.id
      ).lastTransport;
    await api(PLAIN, 'GET', '/api/me', dev.token);
    ok((await transport()) === 'plain', 'server records the teammate as plain');

    // 1. Secure address down: stays on the old one.
    const to = httpsMoveTarget(settings['team-server-url'], moves)!;
    ok(to === SECURE, 'old address (with trailing slash) maps to the secure one');
    let r = await checkHttpsMove(to, settings['team-token'], made.user.id, get);
    if (r.ok) settings['team-server-url'] = to;
    ok(
      !r.ok && settings['team-server-url'] === `${PLAIN}/`,
      `secure address down -> stays (${r.reason})`
    );

    // 2. Secure address up: switches, and the server now sees https.
    proxy = await startProxy();
    r = await checkHttpsMove(to, settings['team-token'], made.user.id, get);
    if (r.ok) settings['team-server-url'] = to;
    ok(
      r.ok && settings['team-server-url'] === SECURE,
      'secure address up + key accepted -> switched'
    );
    ok(
      (await api(settings['team-server-url'], 'GET', '/api/me', settings['team-token'])).status ===
        200,
      'same key works on the new address'
    );
    ok((await transport()) === 'https', 'server now records the teammate as https');
    // Someone sending the headers straight to the port isn't trusted (proxy is 127.0.0.1 here, so
    // this only shows the header path; the not-the-proxy case is in server/test/security.test.js).

    // 3. Signed update through the real PluginUpdater.
    const dir = path.join(scratch, 'vault', '.obsidian', 'plugins', 'kanban-custom');
    const resetPlugin = (version: string) => {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ ...manifest, version }));
      fs.writeFileSync(path.join(dir, 'main.js'), '/* old */');
      fs.writeFileSync(path.join(dir, 'styles.css'), '/* old */');
    };
    const snapshot = () =>
      ['main.js', 'manifest.json', 'styles.css']
        .map((f) => sha(fs.readFileSync(path.join(dir, f))))
        .join();
    const warnings: string[] = [];
    const makeUpdater = (version: string, isOwner: boolean) => {
      const vaultRoot = path.join(scratch, 'vault');
      const plugin: any = {
        settings: {
          'team-server-url': settings['team-server-url'],
          'team-token': settings['team-token'],
        },
        manifest: { id: manifest.id, version, dir: '.obsidian/plugins/kanban-custom' },
        team: { checkRelocation: async () => false, isOwner },
        reportWarning: (ctx: string, e: any) => warnings.push(`${ctx}: ${e?.message || e}`),
        app: {
          vault: {
            adapter: {
              read: async (p: string) => fs.readFileSync(path.join(vaultRoot, p), 'utf8'),
              write: async (p: string, s: string) => fs.writeFileSync(path.join(vaultRoot, p), s),
              writeBinary: async (p: string, b: ArrayBuffer) =>
                fs.writeFileSync(path.join(vaultRoot, p), Buffer.from(b)),
            },
          },
        },
      };
      const u = new PluginUpdater(plugin);
      const announced: string[] = [];
      (u as any).announce = (v: string) => announced.push(v);
      return { u, announced };
    };

    resetPlugin('2.1.67');
    let { u, announced } = makeUpdater('2.1.67', false);
    await u.check(false);
    const files = ['main.js', 'manifest.json', 'styles.css'].map((f) =>
      sha(fs.readFileSync(path.join(dir, f)))
    );
    const published = ['main.js', 'manifest.json', 'styles.css'].map((f) =>
      sha(fs.readFileSync(path.join(pub, f)))
    );
    ok(announced.join() === '2.1.68', 'signed 2.1.68 accepted and announced');
    ok(files.join() === published.join(), 'installed files are byte-identical to the signed ones');

    // 4. Tampered main.js on the server: refused, nothing written, only the owner is told.
    fs.appendFileSync(path.join(pub, 'main.js'), '\n;globalThis.pwned = 1;\n');
    resetPlugin('2.1.67');
    let before = snapshot();
    notices.length = 0;
    ({ u, announced } = makeUpdater('2.1.67', false));
    await u.check(false);
    ok(
      announced.length === 0 && snapshot() === before,
      'tampered main.js refused; plugin folder untouched (teammate)'
    );
    ok(notices.length === 0, 'teammate sees no notice');
    ok(
      warnings.some((w) => /main\.js does not match/.test(w)),
      'refusal reported to the server log (client-warn)'
    );
    ({ u, announced } = makeUpdater('2.1.67', true));
    await u.check(false);
    ok(announced.length === 0 && snapshot() === before, 'tampered main.js refused (owner)');
    ok(
      notices.some((n) => /refused/.test(n)),
      `owner is told: "${notices.at(-1)}"`
    );

    // 5. Signature removed (an unsigned release): refused.
    fs.copyFileSync(path.join(ROOT, 'main.js'), path.join(pub, 'main.js'));
    fs.renameSync(path.join(pub, 'release.json.sig'), path.join(pub, 'sig.bak'));
    ({ u, announced } = makeUpdater('2.1.67', false));
    await u.check(false);
    ok(
      announced.length === 0 && snapshot() === before,
      'release without a signature not installed'
    );
    fs.renameSync(path.join(pub, 'sig.bak'), path.join(pub, 'release.json.sig'));

    // 6. No downgrade: a plugin already on 2.1.69 ignores the signed 2.1.68.
    resetPlugin('2.1.69');
    before = snapshot();
    ({ u, announced } = makeUpdater('2.1.69', true));
    await u.check(false);
    ok(
      announced.length === 0 && snapshot() === before,
      'running 2.1.69: signed 2.1.68 not installed'
    );
  } finally {
    proxy?.close();
    server.kill();
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  if (fails) {
    console.error(`${fails} e2e checks failed`);
    process.exit(1);
  }
  console.log('e2e security checks passed');
})();
