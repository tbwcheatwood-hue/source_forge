#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
for script in desktop-launch.sh scripts/*.sh packages/*.sh; do
  bash -n "$script"
done
missing=0
for artifact in node_modules/electron/dist/electron dist/index.html dist-electron/main.cjs; do
  if [ ! -e "$artifact" ]; then
    echo "missing: $artifact" >&2
    missing=1
  fi
done
if [ "$missing" -ne 0 ]; then
  echo "package-ready: false" >&2
  exit 1
fi
echo "package-ready: true"
