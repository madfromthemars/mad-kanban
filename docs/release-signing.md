# Signed plugin releases

Teammates' plugins update themselves from the team server (`<server>/plugin/`). From 2.1.68
on, a plugin installs an update only when it is signed by a key built into the plugin.

## How it works

- `scripts/release-plugin.sh <version>` builds, then `scripts/sign-release.mjs sign` writes
  `release.json` (plugin id, version, sha256 of `main.js`, `manifest.json`, `styles.css`) and
  `release.json.sig` (ECDSA P-256 / SHA-256, raw r||s, base64) into `server/public/plugin/`.
  `sign-release.mjs verify` then checks that output with the public keys in
  `src/team/releaseKeys.ts` and checks that the freshly built `main.js` contains those keys.
  Any failure stops the script before anything is uploaded. `manifest.json` is uploaded last.
- The plugin (`src/team/releaseVerify.ts`, called from `PluginUpdater.check`) downloads
  `release.json`, its signature and the three files into memory, checks the signature against
  `RELEASE_KEYS`, every hash, the plugin id, that `manifest.json` says the same version, and that
  the version is newer than the one running (no downgrade). Only then it writes the files.
- On a refusal it keeps the current version, logs to the console, reports a `[client-warn] …
  update` line to the server log, and shows a notice to the **owner only**. Teammates see nothing.
- ECDSA P-256 + SHA-256 is used because WebCrypto supports it on Obsidian desktop (Electron)
  and on the iOS and Android WebViews. (Ed25519 in WebCrypto is not available on every phone yet.)

## First signed release is trust-on-first-use

2.1.67 and older don't check anything. The first signed release (2.1.68) is fetched by 2.1.67
the old way, so it is only as safe as that download: release it over the https address only
after devices have moved, or accept that the step itself isn't protected. From then on every
update is checked.

Phones that install through BRAT/GitHub (`scripts/github-release.sh`) don't use this path.

## Keys

| Key | Where | Use |
|---|---|---|
| main `663325bef29c3423` | `~/.hermes/secrets/mad-kanban-release-key.pem` (mode 600, owner's Mac only) | every release |
| backup `e40d9ec56c4e3b11` | `~/.hermes/secrets/mad-kanban-release-key.backup.pem` for now; **move it offline** (USB stick / password manager) and delete it from the Mac | only if the main key is lost |

Never commit a key (`*.pem` is in `.gitignore`) or upload it anywhere. Back up the main key too
(same offline place as the backup is fine, but not in the vault, the repo or the server).

`MAD_KANBAN_RELEASE_KEY=/path/key.pem scripts/release-plugin.sh <v>` signs with another key.
`node scripts/sign-release.mjs pubkey <key.pem>` prints a key's line for `releaseKeys.ts`.

## Key lost or leaked

- **Main key lost:** sign the next release with the backup key (`MAD_KANBAN_RELEASE_KEY=…backup.pem`).
  In that same release, put a new main key in `releaseKeys.ts` (`node scripts/sign-release.mjs keygen <new.pem>`).
  From the next release on, sign with the new key.
- **Main key leaked:** same, and in that release remove the leaked key from `releaseKeys.ts`.
  Plugins that already run the new release stop trusting the leaked key.
- **Both keys lost:** no plugin will take an automatic update any more. Every device needs one
  manual install (vault zip `kanban-custom.zip` or BRAT) of a build that carries new keys.
  There is deliberately no bypass, because a bypass would work for an attacker too.
