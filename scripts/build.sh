#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ${1:-} == --typecheck ]]; then
    stage=$(mktemp -d)
    trap 'rm -rf "$stage"' EXIT
    mkdir -p "$stage/plugins/types"
    cp -R plugins/roles "$stage/plugins/"
    cp -R plugins/types "$stage/plugins/"
    cp tsconfig.json "$stage/"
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
assert not manifest.get("stores")
assert set(manifest["capabilities"]) == {"process", "server-write"}
assert (root / manifest.get("entry", "init.js")).is_file()
PY
node --check plugins/roles/init.js
node --check plugins/roles/role-settings.js
node --check plugins/roles/settings-panel.js
PYTHONPATH=scripts python3 -B -m unittest discover -s test -p 'test_server_roles.py'
