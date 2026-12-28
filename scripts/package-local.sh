#!/usr/bin/env bash
# Build a self-contained user-local Source Forge install.
# Layout: ~/.local/opt/source-forge/{app,electron} + ~/.local/bin/source-forge + desktop entry.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
export PATH="${HOME}/.local/bin:${HOME}/.local/opt/node-v26.15.1-linux-x64/bin:${PATH}"

SKIP_BUILD=0
for arg in "$@"; do
    case "$arg" in
        --skip-build) SKIP_BUILD=1 ;;
        *) echo "Unknown option: $arg" >&2; exit 2 ;;
    esac
done

INSTALL_DIR="${SOURCE_FORGE_INSTALL_DIR:-$HOME/.local/opt/source-forge}"
BIN_DIR="${SOURCE_FORGE_BIN_DIR:-$HOME/.local/bin}"
ELECTRON_DIST="$REPO/node_modules/electron/dist"

if [ "$SKIP_BUILD" -eq 0 ]; then
    npm run build
fi

if [ ! -f "$REPO/dist-electron/main.cjs" ] || [ ! -f "$REPO/dist/index.html" ]; then
    echo "Built app missing. Run: npm run build" >&2
    exit 1
fi
if [ ! -x "$ELECTRON_DIST/electron" ]; then
    echo "Electron binary not found at $ELECTRON_DIST/electron. Run: npm install" >&2
    exit 1
fi
if [ ! -f "$REPO/LICENSE" ]; then
    echo "LICENSE file is missing." >&2
    exit 1
fi

mkdir -p "$(dirname "$INSTALL_DIR")" "$BIN_DIR"
STAGE="$(mktemp -d "$(dirname "$INSTALL_DIR")/.source-forge-stage.XXXXXX")"
BACKUP=""
cleanup() {
    if [ -n "$STAGE" ] && [ -d "$STAGE" ]; then rm -rf "$STAGE"; fi
}
trap cleanup EXIT

mkdir -p "$STAGE/app" "$STAGE/electron"
cp -a "$ELECTRON_DIST/." "$STAGE/electron/"
cp -a "$REPO/dist" "$REPO/dist-electron" "$REPO/resources" "$REPO/package.json" "$REPO/LICENSE" "$STAGE/app/"
chmod +x "$STAGE/electron/electron" 2>/dev/null || true

VERSION="$(node -p "require('$REPO/package.json').version" 2>/dev/null || printf '1.0.0')"
printf 'Source Forge %s\nInstalled: %s\nLayout: app/ (built files, resources), electron/ (runtime)\n' "$VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$STAGE/app/install-info.txt"

if [ -e "$INSTALL_DIR" ]; then
    BACKUP="${INSTALL_DIR}.old.$$"
    mv "$INSTALL_DIR" "$BACKUP"
fi
if ! mv "$STAGE" "$INSTALL_DIR"; then
    if [ -n "$BACKUP" ] && [ -e "$BACKUP" ]; then mv "$BACKUP" "$INSTALL_DIR"; fi
    echo "Could not replace $INSTALL_DIR" >&2
    exit 1
fi
STAGE=""
if [ -n "$BACKUP" ] && [ -e "$BACKUP" ]; then rm -rf "$BACKUP"; fi

# Launcher (atomic replace)
LAUNCHER_TMP="$(mktemp "$BIN_DIR/.source-forge.XXXXXX")"
cat > "$LAUNCHER_TMP" <<EOF
#!/usr/bin/env bash
# Source Forge installed launcher
set -euo pipefail
APP_DIR="$INSTALL_DIR"
export PATH="\${HOME}/.local/bin:\${PATH}"
ELECTRON="\$APP_DIR/electron/electron"
if [ ! -x "\$ELECTRON" ]; then
    echo "Source Forge runtime missing at \$ELECTRON. Re-run: npm run package:local" >&2
    exit 1
fi
SANDBOX_ARGS=()
if [ "\${SOURCE_FORGE_USE_SANDBOX:-0}" != "1" ]; then
    SANDBOX_ARGS+=(--no-sandbox)
fi
exec "\$ELECTRON" "\$APP_DIR/app" --disable-dev-server-access "\${SANDBOX_ARGS[@]}" "\$@"
EOF
chmod 755 "$LAUNCHER_TMP"
mv -f "$LAUNCHER_TMP" "$BIN_DIR/source-forge"

# Desktop entry (best effort)
desktop_exec_quote() {
    local value="$1"
    printf '"%s"' "$(printf '%s' "$value" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/`/\\`/g' -e 's/\$/\\$/g' -e 's/%/%%/g')"
}
APPS_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP_DIR="$(xdg-user-dir DESKTOP 2>/dev/null || printf '%s' "$HOME/Desktop")"
mkdir -p "$APPS_DIR" "$DESKTOP_DIR"
DESKTOP_TMP="$(mktemp)"
EXEC_LINE="$(desktop_exec_quote "$BIN_DIR/source-forge")"
ICON_VALUE="$(printf '%s' "$INSTALL_DIR/app/resources/icon.png" | sed -e 's/\\/\\\\/g')"
cat > "$DESKTOP_TMP" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Source Forge
GenericName=AI App Builder
Comment=Start Source Forge, the local AI-native app builder
Exec=$EXEC_LINE
Icon=$ICON_VALUE
Terminal=false
Categories=Development;
StartupNotify=true
EOF
install -m 755 "$DESKTOP_TMP" "$APPS_DIR/source-forge.desktop"
install -m 755 "$DESKTOP_TMP" "$DESKTOP_DIR/Source Forge.desktop"
rm -f "$DESKTOP_TMP"
gio set "$DESKTOP_DIR/Source Forge.desktop" metadata::trusted true >/dev/null 2>&1 || true
gio set "$APPS_DIR/source-forge.desktop" metadata::trusted true >/dev/null 2>&1 || true
command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$APPS_DIR" >/dev/null 2>&1 || true

echo "Source Forge $VERSION installed at $INSTALL_DIR"
echo "Launcher: $BIN_DIR/source-forge"
echo "Desktop entry: $APPS_DIR/source-forge.desktop"
echo "Smoke check against the install: npm run test:smoke -- --installed"
