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
  // main key: ~/.hermes/secrets/mad-kanban-release-key.pem (owner's Mac)
  {
    id: '663325bef29c3423',
    spki: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPs/U0oRb+FajYu2k+5F+SVm9Nm24r+0x9r/Fsg9lqIK8xJuJoYhQbms40nspoBe6ebhw4PbAaor9kRwUCMdnFQ==',
  },
  // backup key: mad-kanban-release-key.backup.pem, to be kept offline (docs/release-signing.md)
  {
    id: 'e40d9ec56c4e3b11',
    spki: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAExaBG6Lnb7h70xMaDEC/TM+o9G/izZB6sWUtJTLATnmSEVpFP8dH41C5Pj/Mau7N47kpzFlsEtPtUKVl/1PUvsw==',
  },
  // RELEASE-KEYS-END
];
