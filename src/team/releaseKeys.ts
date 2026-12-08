// Release signing keys. Plugin updates from the team server are accepted only when
// release.json is signed by one of these keys (ECDSA P-256 / SHA-256, WebCrypto).
//
// The private halves never live in the repo: the main key is on the owner's Mac at
// ~/.hermes/secrets/mad-kanban-release-key.pem; the backup key is meant to be kept offline
// (see docs/release-signing.md). Keeping a backup public key here means a lost main key
// does not need a manual reinstall on every device: sign with the backup, then ship a
// release that lists a new key.
//
// To add or replace a key: add its line here, release it signed with a key that is
// already listed, and only then start signing with the new one.

export interface ReleaseKey {
  /** First 16 hex chars of sha256(spki). */
  id: string;
  /** base64 SubjectPublicKeyInfo (DER) of an ECDSA P-256 public key. */
  spki: string;
}

export const RELEASE_KEYS: ReleaseKey[] = [
  // RELEASE-KEYS-BEGIN (scripts/sign-release.mjs reads this list)
  // RELEASE-KEYS-END
];
