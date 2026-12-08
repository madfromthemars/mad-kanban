#!/usr/bin/env bash
# Publish a new plugin version to the team server. Every connected Obsidian
# picks it up within a few hours (or on restart / "Check for plugin updates").
#
#   scripts/release-plugin.sh 2.1.1
set -euo pipefail

VERSION="${1:?usage: scripts/release-plugin.sh <version, e.g. 2.1.1>}"
HOST="${KANBAN_HOST:-abdulaziz_pensiya@170.168.60.196}"
REMOTE_DIR="${KANBAN_REMOTE_DIR:-kanban-server}"
VAULT_PLUGIN="${KANBAN_VAULT_PLUGIN:-$HOME/Documents/MADHause/.obsidian/plugins/kanban-custom}"

cd "$(dirname "$0")/.."

# Every release is signed (docs/release-signing.md): plugins refuse unsigned updates.
RELEASE_KEY="${MAD_KANBAN_RELEASE_KEY:-$HOME/.hermes/secrets/mad-kanban-release-key.pem}"
if [ ! -f "$RELEASE_KEY" ]; then
  echo "ERROR: release signing key not found at $RELEASE_KEY" >&2
  echo "       Teammates' plugins only install signed releases. See docs/release-signing.md." >&2
  exit 1
fi

node -e '
const fs = require("fs");
const v = process.argv[1];
for (const f of ["manifest.json", "package.json"]) {
  const j = JSON.parse(fs.readFileSync(f, "utf8"));
  j.version = v;
  fs.writeFileSync(f, JSON.stringify(j, null, f === "manifest.json" ? "\t" : 2) + "\n");
}' "$VERSION"

npm run build >/dev/null

OUT=server/public
mkdir -p "$OUT/plugin"
cp manifest.json main.js styles.css "$OUT/plugin/"
# Sign (release.json + release.json.sig), then check the result exactly like the plugin
# will, with the keys built into this main.js. Stops here on any problem: nothing uploaded.
node scripts/sign-release.mjs sign "$OUT/plugin" "$RELEASE_KEY"
node scripts/sign-release.mjs verify "$OUT/plugin" main.js
# "What's new": the Telegram bot sends docs/whats-new/<version>.md to everyone connected.
# No file, no announcement (fine for small fixes).
NOTES="docs/whats-new/$VERSION.md"
if [ -f "$NOTES" ]; then
  { echo "<!-- version: $VERSION -->"; cat "$NOTES"; } > "$OUT/plugin/whats-new.md"
  echo "release notes: $NOTES (sent by the Telegram bot)"
else
  rm -f "$OUT/plugin/whats-new.md"
fi
TMP=$(mktemp -d)
mkdir "$TMP/kanban-custom"
cp manifest.json main.js styles.css "$TMP/kanban-custom/"
rm -f "$OUT/kanban-custom.zip"
(cd "$TMP" && COPYFILE_DISABLE=1 zip -qr -X "$OLDPWD/$OUT/kanban-custom.zip" kanban-custom)
rm -rf "$TMP"

ssh "$HOST" "mkdir -p ~/$REMOTE_DIR/public/plugin"
scp -q "$OUT/kanban-custom.zip" "$HOST:$REMOTE_DIR/public/"
# whats-new.md first, so the server never sees the new version without its notes.
if [ -f "$OUT/plugin/whats-new.md" ]; then
  scp -q "$OUT/plugin/whats-new.md" "$HOST:$REMOTE_DIR/public/plugin/"
else
  ssh "$HOST" "rm -f ~/$REMOTE_DIR/public/plugin/whats-new.md"
fi
scp -q "$OUT/plugin/main.js" "$OUT/plugin/styles.css" "$OUT/plugin/release.json" "$OUT/plugin/release.json.sig" "$HOST:$REMOTE_DIR/public/plugin/"
# manifest.json last: plugins only start updating once it shows the new version.
scp -q "$OUT/plugin/manifest.json" "$HOST:$REMOTE_DIR/public/plugin/"

if [ -d "$VAULT_PLUGIN" ]; then
  cp manifest.json main.js styles.css "$VAULT_PLUGIN/"
fi

echo "published $VERSION"
echo "next: commit + push the bump, then scripts/github-release.sh (phones install via BRAT from GitHub)"
