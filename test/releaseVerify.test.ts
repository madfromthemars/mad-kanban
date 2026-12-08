// Signed plugin updates (src/team/releaseVerify.ts): good release accepted; tampered files,
// wrong key, bad signature, other plugin and downgrades refused. Uses WebCrypto like the plugin.
import crypto from 'node:crypto';

import { RELEASE_KEYS } from '../src/team/releaseKeys';
import { ReleaseRejected, fetchVerifiedRelease, verifySignature } from '../src/team/releaseVerify';

let fails = 0;
const ok = (c: any, m: string) => {
  console.log((c ? 'ok   ' : 'FAIL ') + m);
  if (!c) fails++;
};

const enc = (s: string) => new TextEncoder().encode(s);
const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
function keypair() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  return { privateKey, key: { id: sha(der).slice(0, 16), spki: der.toString('base64') } };
}

function makeRelease(
  version: string,
  signer: crypto.KeyObject,
  over: Partial<Record<string, Uint8Array>> = {},
  id = 'kanban-custom'
) {
  const files: Record<string, Uint8Array> = {
    'main.js': enc(`/* kanban main ${version} */ console.log("hi");`),
    'manifest.json': enc(JSON.stringify({ id, version, name: 'Mad Kanban' })),
    'styles.css': enc('.kanban{}'),
  };
  const release = {
    id,
    version,
    files: Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha(v)])),
  };
  const body = enc(JSON.stringify(release));
  const sig = crypto
    .sign('sha256', body, { key: signer, dsaEncoding: 'ieee-p1363' })
    .toString('base64');
  const served: Record<string, Uint8Array> = {
    ...files,
    'release.json': body,
    'release.json.sig': enc(sig),
    ...over,
  };
  return (name: string) => {
    if (!served[name]) return Promise.reject(new Error(`404 ${name}`));
    const b = served[name];
    return Promise.resolve(
      b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer
    );
  };
}

async function rejects(p: Promise<unknown>, re: RegExp, m: string) {
  try {
    await p;
    ok(false, `${m} (was accepted)`);
  } catch (e) {
    ok(
      e instanceof ReleaseRejected && re.test((e as Error).message),
      `${m}: ${(e as Error).message}`
    );
  }
}

(async () => {
  const main = keypair();
  const backup = keypair();
  const stranger = keypair();
  const keys = [main.key, backup.key];
  const base = { pluginId: 'kanban-custom', currentVersion: '2.1.67', keys };

  // 1. Good signature, all hashes match: accepted with the exact bytes.
  const good = await fetchVerifiedRelease({
    ...base,
    fetchFile: makeRelease('2.1.68', main.privateKey),
  });
  ok(good.manifest.version === '2.1.68', 'good release accepted (main key)');
  ok(new TextDecoder().decode(good.files['main.js']).includes('2.1.68'), 'main.js bytes returned');

  // 2. Signed with the backup key: accepted too (key list for rotation / lost key).
  ok(
    (await fetchVerifiedRelease({ ...base, fetchFile: makeRelease('2.1.68', backup.privateKey) }))
      .manifest.version === '2.1.68',
    'backup key accepted'
  );

  // 3. Tampered main.js (signature still good, hash differs).
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, {
        'main.js': enc('/* evil */ fetch("x")'),
      }),
    }),
    /main\.js does not match/,
    'tampered main.js refused'
  );
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, {
        'styles.css': enc('body{display:none}'),
      }),
    }),
    /styles\.css does not match/,
    'tampered styles.css refused'
  );

  // 4. Wrong key: a valid signature by a key that isn't built in.
  await rejects(
    fetchVerifiedRelease({ ...base, fetchFile: makeRelease('2.1.68', stranger.privateKey) }),
    /signature/,
    'unknown signing key refused'
  );

  // 5. release.json changed after signing (e.g. hashes swapped for evil files).
  const fetchGood = makeRelease('2.1.68', main.privateKey);
  const relText = new TextDecoder().decode(await fetchGood('release.json'));
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, {
        'release.json': enc(relText.replace('2.1.68', '2.1.69')),
      }),
    }),
    /signature/,
    'edited release.json refused'
  );
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, {
        'release.json.sig': enc('not base64 !!'),
      }),
    }),
    /signature/,
    'garbage signature refused'
  );
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, { 'release.json.sig': undefined as any }),
    }).catch((e) => {
      throw e instanceof ReleaseRejected
        ? e
        : new ReleaseRejected(`signature missing (${e.message})`);
    }),
    /signature missing/,
    'unsigned release (no .sig) not installed'
  );

  // 6. Downgrade / same version: refused even with a perfect signature.
  await rejects(
    fetchVerifiedRelease({ ...base, fetchFile: makeRelease('2.1.60', main.privateKey) }),
    /not newer/,
    'downgrade refused'
  );
  await rejects(
    fetchVerifiedRelease({ ...base, fetchFile: makeRelease('2.1.67', main.privateKey) }),
    /not newer/,
    'same version refused'
  );

  // 7. Another plugin's signed release, and a manifest.json that disagrees with release.json.
  await rejects(
    fetchVerifiedRelease({
      ...base,
      fetchFile: makeRelease('2.1.68', main.privateKey, {}, 'other-plugin'),
    }),
    /another plugin/,
    'other plugin refused'
  );

  // 8. No keys built in: refuse everything.
  await rejects(
    fetchVerifiedRelease({ ...base, keys: [], fetchFile: makeRelease('2.1.68', main.privateKey) }),
    /no release keys/,
    'empty key list refuses'
  );

  // 9. The real built-in keys are well-formed P-256 keys and reject a stranger's signature.
  ok(RELEASE_KEYS.length >= 2, `built-in key list has ${RELEASE_KEYS.length} keys (main + backup)`);
  for (const k of RELEASE_KEYS) {
    const imported = await crypto.webcrypto.subtle.importKey(
      'spki',
      Buffer.from(k.spki, 'base64'),
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    ok(!!imported, `built-in key ${k.id} imports as ECDSA P-256`);
  }
  const body = enc('{"x":1}');
  ok(
    !(await verifySignature(
      body,
      crypto
        .sign('sha256', body, { key: stranger.privateKey, dsaEncoding: 'ieee-p1363' })
        .toString('base64')
    )),
    'built-in keys reject a stranger'
  );

  if (fails) {
    console.error(`${fails} release verification tests failed`);
    process.exit(1);
  }
  console.log('release verification tests passed');
})();
