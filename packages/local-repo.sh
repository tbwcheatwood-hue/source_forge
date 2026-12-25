#!/usr/bin/env bash
set -u
cd "$(dirname "$0")/.."
bash -n desktop-launch.sh
echo "package-ready: true"
