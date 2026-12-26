#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
bash -n desktop-launch.sh
echo "package-ready: true"
