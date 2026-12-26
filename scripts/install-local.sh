#!/usr/bin/env bash
# Install the Source Forge launcher for the current user.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"

ELECTRON_BIN="$REPO/node_modules/electron/dist/electron"

if [ ! -f "$REPO/dist-electron/main.cjs" ]; then
    echo "Main bundle missing. Run: npm run build"
    exit 1
fi

if [ ! -x "$ELECTRON_BIN" ]; then
    echo "Electron binary not found at $ELECTRON_BIN."
    echo "Run: npm install"
    exit 1
fi

bash -n "$REPO/desktop-launch.sh"
bash "$REPO/desktop-launch.sh" --install-shortcut

echo "Source Forge local install done."
echo "Start it from the desktop shortcut or with: $REPO/desktop-launch.sh --no-sandbox"
