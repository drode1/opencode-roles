#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ${1:-} == --typecheck ]]; then
	tsc -p plugins/tsconfig.json
	exit
fi

python3 - <<'PY'
import json
import tomllib
from pathlib import Path

root = Path("plugins/roles")
manifest = tomllib.loads((root / "plugin.toml").read_text())
assert manifest["id"] == root.name and manifest["contract"] == "1.23"
version = json.loads(Path("package.json").read_text())["version"]
assert manifest["version"] == version
assert not manifest.get("stores")
assert set(manifest["capabilities"]) == {"process", "server-write"}
assert (root / manifest.get("entry", "init.tsx")).is_file()
PY
PYTHONPATH=scripts python3 -B -m unittest discover -s test -p 'test_server_roles.py'
