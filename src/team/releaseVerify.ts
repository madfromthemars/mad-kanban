// Signed plugin updates. Pure WebCrypto (crypto.subtle), so it works the same on Obsidian
// desktop (Electron) and on iOS/Android. Unit-tested in test/releaseVerify.test.ts.
//
// The release script (scripts/sign-release.mjs) publishes next to the plugin files:
//   release.json      {"id","version","files":{"main.js":sha256hex,"manifest.json":…,"styles.css":…}}
//   release.json.sig  base64 ECDSA P-256 / SHA-256 signature of the exact release.json bytes
//                     (raw r||s, 64 bytes: the format WebCrypto produces and expects)
// Nothing is written to disk until the signature, every hash, the plugin id and the
// version (no downgrade) all check out.
import { RELEASE_KEYS, ReleaseKey } from './releaseKeys';

/** "2.10.0" > "2.9.3" (same rule as PluginUpdater.isNewerVersion; kept here so this file stays pure). */
export function isNewerVersion(remote: string, local: string) {
  const a = String(remote || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const b = String(local || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return false;
}

export const RELEASE_FILES = ['main.js', 'manifest.json', 'styles.css'] as const;
export type ReleaseFile = (typeof RELEASE_FILES)[number];

export interface ReleaseManifest {
  id: string;
  version: string;
  files: Record<ReleaseFile, string>;
}

export class ReleaseRejected extends Error {}

const b64dec = (s: string) => {
  const bin = atob(String(s || '').trim());
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
};
const hex = (buf: ArrayBuffer) =>
  Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');

function subtle(): SubtleCrypto {
  const s = (globalThis as any).crypto?.subtle as SubtleCrypto | undefined;
  if (!s) throw new ReleaseRejected('this device has no WebCrypto');
  return s;
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array): Promise<string> {
  return hex(await subtle().digest('SHA-256', data as BufferSource));
}

/** True when `sig` is a valid signature of `data` by one of `keys`. */
export async function verifySignature(
  data: Uint8Array,
  sigB64: string,
  keys: ReleaseKey[] = RELEASE_KEYS
): Promise<boolean> {
  let sig: Uint8Array;
  try {
    sig = b64dec(sigB64);
  } catch {
    return false;
  }
  for (const k of keys) {
    try {
      const key = await subtle().importKey(
        'spki',
        b64dec(k.spki) as BufferSource,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
      );
      if (
        await subtle().verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          key,
          sig as BufferSource,
          data as BufferSource
        )
      )
        return true;
    } catch {
      /* bad key entry or signature shape: try the next key */
    }
  }
  return false;
}

export type FetchBytes = (name: string) => Promise<ArrayBuffer>;

/**
 * Download and check a release. `fetchFile(name)` returns the bytes of a file published
 * under /plugin/ (throws on HTTP errors). Returns the verified files; throws
 * ReleaseRejected when anything doesn't check out.
 */
export async function fetchVerifiedRelease(opts: {
  fetchFile: FetchBytes;
  pluginId: string;
  /** Version running now (and any newer one already downloaded): never go below it. */
  currentVersion: string;
  keys?: ReleaseKey[];
}): Promise<{ manifest: ReleaseManifest; files: Record<ReleaseFile, ArrayBuffer> }> {
  const keys = opts.keys ?? RELEASE_KEYS;
  if (!keys.length) throw new ReleaseRejected('no release keys built in');
  const [rel, sig] = await Promise.all([
    opts.fetchFile('release.json'),
    opts.fetchFile('release.json.sig'),
  ]);
  const relBytes = new Uint8Array(rel);
  if (!(await verifySignature(relBytes, new TextDecoder().decode(sig), keys))) {
    throw new ReleaseRejected('release signature is not valid');
  }
  let manifest: ReleaseManifest;
  try {
    manifest = JSON.parse(new TextDecoder().decode(relBytes));
  } catch {
    throw new ReleaseRejected('release.json is not valid JSON');
  }
  if (manifest?.id !== opts.pluginId)
    throw new ReleaseRejected(`release is for another plugin (${manifest?.id})`);
  if (!manifest.version || !isNewerVersion(manifest.version, opts.currentVersion)) {
    throw new ReleaseRejected(
      `release ${manifest?.version} is not newer than ${opts.currentVersion}`
    );
  }
  const files = {} as Record<ReleaseFile, ArrayBuffer>;
  await Promise.all(
    RELEASE_FILES.map(async (name) => {
      const want = String(manifest.files?.[name] || '').toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(want))
        throw new ReleaseRejected(`release.json has no hash for ${name}`);
      const bytes = await opts.fetchFile(name);
      if ((await sha256Hex(bytes)) !== want)
        throw new ReleaseRejected(`${name} does not match the signed release`);
      files[name] = bytes;
    })
  );
  // The manifest Obsidian will read must say the same thing as the signed one.
  let pm: any;
  try {
    pm = JSON.parse(new TextDecoder().decode(files['manifest.json']));
  } catch {
    throw new ReleaseRejected('manifest.json is not valid JSON');
  }
  if (pm?.id !== opts.pluginId || pm?.version !== manifest.version) {
    throw new ReleaseRejected('manifest.json does not match the signed release');
  }
  return { manifest, files };
}
