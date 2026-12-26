#!/usr/bin/env bash
# Open the Source Forge desktop app.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export PATH="${HOME}/.local/bin:${HOME}/.local/opt/node-v26.15.1-linux-x64/bin:${PATH}"

ELECTRON_DIR="$REPO/node_modules/electron/dist"
ELECTRON_BIN="$ELECTRON_DIR/electron"
LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/source-forge"
LOG="$LOG_DIR/source-forge-launch.log"
ICON="$REPO/resources/icon.png"
NO_SANDBOX=0
INSTALL_SHORTCUT=0

for arg in "$@"; do
    case "$arg" in
        --no-sandbox) NO_SANDBOX=1 ;;
        --install-shortcut) INSTALL_SHORTCUT=1 ;;
    esac
done

mkdir -p "$LOG_DIR"

desktop_exec_quote() {
    local value="$1"
    local escaped
    escaped="$(printf '%s' "$value" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e 's/`/\\`/g' -e 's/\$/\\$/g' -e 's/%/%%/g')"
    printf '"%s"' "$escaped"
}

install_shortcut() {
    local apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    local desktop_dir
    desktop_dir="$(xdg-user-dir DESKTOP 2>/dev/null || printf '%s' "$HOME/Desktop")"
    local launcher="$apps/source-forge.desktop"
    local tmp
    local exec_line icon_value
    exec_line="$(desktop_exec_quote "$REPO/desktop-launch.sh")"
    icon_value="$(printf '%s' "$ICON" | sed -e 's/\\/\\\\/g')"
    mkdir -p "$apps" "$desktop_dir"
    tmp="$(mktemp)"
    cat >"$tmp" <<EOF
[Desktop Entry]
Version=1.0
Type=Application
Name=Source Forge
GenericName=AI App Builder
Comment=Start Source Forge, the local AI-native app builder
Exec=$exec_line
Icon=$icon_value
Terminal=false
Categories=Development;
StartupNotify=true
EOF
    install -m 755 "$tmp" "$launcher"
    install -m 755 "$tmp" "$desktop_dir/Source Forge.desktop"
    rm -f "$tmp"
    gio set "$desktop_dir/Source Forge.desktop" metadata::trusted true >/dev/null 2>&1 || true
    gio set "$launcher" metadata::trusted true >/dev/null 2>&1 || true
    command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$apps" >/dev/null 2>&1 || true
}

fail() {
    local message="$1"
    printf '%s\n' "$message" >>"$LOG"
    if command -v zenity >/dev/null 2>&1; then
        zenity --error --title="Source Forge" --width=520 --text="$message\n\nLog: $LOG" >/dev/null 2>&1 &
    elif command -v notify-send >/dev/null 2>&1; then
        notify-send "Source Forge" "$message. Log: $LOG"
    fi
    exit 1
}

if [ "$INSTALL_SHORTCUT" -eq 1 ]; then
    install_shortcut
    printf 'Source Forge desktop shortcut installed.\n'
    exit 0
fi

if [ ! -x "$ELECTRON_BIN" ]; then
    fail "Electron binary not found at $ELECTRON_BIN. Reinstall node_modules or unpack Electron into node_modules/electron/dist."
fi

SUDO_SANDBOX="$(find "$ELECTRON_DIR" -name chrome-sandbox -type f 2>/dev/null | head -1 || true)"
if [ -n "$SUDO_SANDBOX" ]; then
    chmod 4755 "$SUDO_SANDBOX" 2>/dev/null || true
fi

ELECTRON_ARGS=("$REPO")
if [ "$NO_SANDBOX" -eq 1 ]; then
    ELECTRON_ARGS+=(--no-sandbox)
fi
ELECTRON_ARGS+=(--disable-dev-server-access)

exec "$ELECTRON_BIN" "${ELECTRON_ARGS[@]}"
