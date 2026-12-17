#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ${1:-} == --typecheck ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    base=https://raw.githubusercontent.com/anomalyco/opencode-rune/7939c5a66431cc79db94c6ac9cd72071d1ff28d9/plugins
    mkdir -p "$stage/plugins/types"
    cp -R plugins/roles "$stage/plugins/"
    cp tsconfig.json "$stage/"
    for file in opencode.d.ts types/plugin.d.ts types/ui.d.ts; do
        curl --fail --silent --show-error --location --retry 2 "$base/$file" -o "$stage/plugins/$file"
    done
    tsc -p "$stage/tsconfig.json"
    exit
fi

python3 - <<'PY'
import json
import tomllib
from pathlib import Path

root = Path("plugins/roles")
manifest = tomllib.loads((root / "plugin.toml").read_text())
assert manifest["id"] == root.name and manifest["contract"] == "1.19"
version = json.loads(Path("package.json").read_text())["version"]
assert manifest["version"] == version
assert [store["name"] for store in manifest["stores"]] == ["config", "selection"]
assert (root / manifest.get("entry", "init.js")).is_file()
PY
node --check plugins/roles/init.js
node --check plugins/roles/role-settings.js
node --check plugins/roles/settings-panel.js
node --check plugins/roles/server-editor.js
PYTHONPATH=scripts python3 -B -m unittest discover -s test -p 'test_server_roles.py'
