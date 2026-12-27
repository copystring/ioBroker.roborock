#!/usr/bin/env bash
# Linux CI: run from the project root after the release build, or pass its .tgz.
set -euo pipefail
probe=$(cd "$(dirname "$0")" && pwd)/packed-dock.cjs
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if (($#)); then
    archive=$(realpath "$1")
else
    archive="$work/$(npm pack --silent --ignore-scripts --pack-destination "$work")"
fi
unset NODE_PATH NODE_OPTIONS TSX_TSCONFIG_PATH
export TSX_DISABLE_CACHE=1
cd "$work"
printf '%s\n' '{"private":true}' >package.json
npm install --ignore-scripts --omit=dev --no-audit --no-fund --no-save "$archive" tsx@4.23.15
cd node_modules/iobroker.roborock
node -r tsx/cjs "$probe"
