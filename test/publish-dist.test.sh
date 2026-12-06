#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
git init --bare -q "$sandbox/origin"
git init -q -b main "$sandbox/source"
cd "$sandbox/source"
mkdir -p plugins scripts
cp -R "$root/plugins/roles" plugins/
cp "$root/scripts/publish.sh" scripts/
cp "$root"/{README.md,CHANGELOG.md,package.json} .
git add .
git -c user.name=fixture -c user.email=fixture@example.invalid commit -qm fixture
git remote add origin "$sandbox/origin"
git push -q origin main
bash scripts/publish.sh
ref=refs/heads/opencode-dist
first=$(git --git-dir="$sandbox/origin" rev-parse "$ref")
diff -u <(printf '%s\n' CHANGELOG.md README.md plugins/roles/{icons/agent-roles.svg,init.js,locales/en.json,locales/ru.json,plugin.toml,role-settings.js,settings-panel.js}) \
    <(git --git-dir="$sandbox/origin" ls-tree -r --name-only "$first")
git diff --exit-code HEAD "$first" -- README.md CHANGELOG.md plugins/roles
bash scripts/publish.sh
[[ $(git --git-dir="$sandbox/origin" rev-parse "$ref") == "$first" ]]
