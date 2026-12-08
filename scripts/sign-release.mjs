#!/usr/bin/env node
// Sign / verify a plugin release (see docs/release-signing.md).
//
//   node scripts/sign-release.mjs keygen <out.pem>          new ECDSA P-256 key (mode 600), prints the key line for releaseKeys.ts
//   node scripts/sign-release.mjs sign <dir> [key.pem]      writes <dir>/release.json + release.json.sig
//   node scripts/sign-release.mjs verify <dir> [main.js]    checks <dir> with the keys embedded in src/team/releaseKeys.ts
//                                                           (and that the built main.js carries those keys)
//
// The default key is ~/.hermes/secrets/mad-kanban-release-key.pem (MAD_KANBAN_RELEASE_KEY overrides).
// Signatures are raw r||s (ieee-p1363), the format WebCrypto verifies.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const FILES = ['main.js', 'manifest.json', 'styles.css'];
const DEFAULT_KEY = process.env.MAD_KANBAN_RELEASE_KEY || path.join(os.homedir(), '.hermes/secrets/mad-kanban-release-key.pem');

const die = (m) => {
  console.error(`sign-release: ${m}`);
  process.exit(1);
};
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function spkiOf(keyObj) {
  const der = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'der' });
  return { spki: der.toString('base64'), id: sha256(der).slice(0, 16) };
}

/** Keys listed in src/team/releaseKeys.ts between the RELEASE-KEYS markers. */
export function embeddedKeys(file = path.join(ROOT, 'src/team/releaseKeys.ts')) {
  const src = fs.readFileSync(file, 'utf8');
  const block = /RELEASE-KEYS-BEGIN[\s\S]*?\n([\s\S]*?)\/\/ RELEASE-KEYS-END/.exec(src)?.[1] || '';
  return [...block.matchAll(/id:\s*'([0-9a-f]{16})',\s*spki:\s*'([A-Za-z0-9+/=]+)'/g)].map((m) => ({ id: m[1], spki: m[2] }));
}

function loadPrivateKey(file) {
  if (!fs.existsSync(file)) die(`release key not found at ${file}. Releases must be signed; see docs/release-signing.md.`);
  const mode = fs.statSync(file).mode & 0o777;
  if (mode & 0o077) die(`${file} is readable by others (mode ${mode.toString(8)}); run chmod 600 on it`);
  const key = crypto.createPrivateKey(fs.readFileSync(file));
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') die(`${file} is not an ECDSA P-256 key`);
  return key;
}

function keygen(out) {
  if (!out) die('usage: keygen <out.pem>');
  if (fs.existsSync(out)) die(`${out} already exists; not overwriting a key`);
  const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
  fs.writeFileSync(out, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600, flag: 'wx' });
  fs.chmodSync(out, 0o600);
  const { id, spki } = spkiOf(privateKey);
  console.log(`created ${out} (mode 600)`);
  console.log(`  { id: '${id}', spki: '${spki}' },`);
}

function sign(dir, keyFile = DEFAULT_KEY) {
  if (!dir) die('usage: sign <dir> [key.pem]');
  const key = loadPrivateKey(keyFile);
  const { id } = spkiOf(key);
  if (!embeddedKeys().some((k) => k.id === id)) die(`key ${id} is not listed in src/team/releaseKeys.ts, so plugins would refuse this release`);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  const files = {};
  for (const f of FILES) files[f] = sha256(fs.readFileSync(path.join(dir, f)));
  const release = { id: manifest.id, version: manifest.version, files, keyId: id, signedAt: new Date().toISOString() };
  const body = Buffer.from(JSON.stringify(release, null, 2) + '\n');
  const sig = crypto.sign('sha256', body, { key, dsaEncoding: 'ieee-p1363' });
  fs.writeFileSync(path.join(dir, 'release.json'), body);
  fs.writeFileSync(path.join(dir, 'release.json.sig'), sig.toString('base64') + '\n');
  console.log(`signed ${manifest.id} ${manifest.version} with key ${id}`);
}

/** Same checks as the plugin (src/team/releaseVerify.ts), with the keys from the source. */
function verify(dir, mainJs) {
  if (!dir) die('usage: verify <dir> [main.js]');
  const keys = embeddedKeys();
  if (!keys.length) die('no keys in src/team/releaseKeys.ts');
  if (mainJs) {
    const code = fs.readFileSync(mainJs, 'utf8');
    for (const k of keys) if (!code.includes(k.spki)) die(`${mainJs} does not contain release key ${k.id}: rebuild`);
  }
  const body = fs.readFileSync(path.join(dir, 'release.json'));
  const sig = Buffer.from(fs.readFileSync(path.join(dir, 'release.json.sig'), 'utf8').trim(), 'base64');
  const good = keys.find((k) => {
    const pub = crypto.createPublicKey({ key: Buffer.from(k.spki, 'base64'), format: 'der', type: 'spki' });
    return crypto.verify('sha256', body, { key: pub, dsaEncoding: 'ieee-p1363' }, sig);
  });
  if (!good) die('signature does not verify with any embedded key');
  const release = JSON.parse(body);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  if (release.id !== manifest.id || release.version !== manifest.version) die('release.json does not match manifest.json');
  for (const f of FILES) if (sha256(fs.readFileSync(path.join(dir, f))) !== release.files[f]) die(`${f} hash mismatch`);
  console.log(`verified ${release.id} ${release.version}: signature by ${good.id}, ${FILES.length} file hashes ok`);
}

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'keygen') keygen(args[0]);
else if (cmd === 'sign') sign(args[0], args[1]);
else if (cmd === 'verify') verify(args[0], args[1]);
else if (cmd === 'pubkey') {
  const { id, spki } = spkiOf(loadPrivateKey(args[0] || DEFAULT_KEY));
  console.log(`  { id: '${id}', spki: '${spki}' },`);
} else die('usage: sign-release.mjs keygen|sign|verify|pubkey …');
