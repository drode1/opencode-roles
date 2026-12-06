#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

source_commit=$(git rev-parse HEAD)
main_tip=$(git ls-remote --exit-code --heads origin refs/heads/main | cut -f1)
if [[ $source_commit != "$main_tip" ]]; then
    printf '%s\n' 'Пропускаю публикацию: main уже обновился.'
    exit 0
fi

branch=refs/heads/opencode-dist
previous=()
if remote=$(git ls-remote --exit-code --heads origin "$branch"); then
    git fetch --no-tags origin "$branch"
    previous=(-p "$(git rev-parse FETCH_HEAD)")
else
    [[ $? == 2 ]] || exit 1
fi

staging=$(mktemp -d)
trap 'rmdir "$staging" 2>/dev/null || { rm -f "$staging/index"; rmdir "$staging"; }' EXIT
export GIT_INDEX_FILE="$staging/index"
git read-tree --empty
manifest=$(node --input-type=module --eval '
    import { readFileSync } from "node:fs";
    const { scripts, devDependencies, ...pkg } = JSON.parse(readFileSync("package.json", "utf8"));
    process.stdout.write(JSON.stringify(pkg, null, 2));
')
blob=$(git hash-object -w --stdin <<<"$manifest")
git update-index --add --cacheinfo "100644,$blob,package.json"
for path in README.md dist/server.js dist/roles.wasm dist/gui-experimental.cjs; do
    blob=$(git hash-object -w -- "$path")
    git update-index --add --cacheinfo "100644,$blob,$path"
done
tree=$(git write-tree)
if [[ -n ${remote:-} && $(git rev-parse 'FETCH_HEAD^{tree}') == "$tree" ]]; then
    printf '%s\n' 'Такая сборка уже опубликована.'
    exit 0
fi
main_tip=$(git ls-remote --exit-code --heads origin refs/heads/main | cut -f1)
[[ $source_commit == "$main_tip" ]] || exit 0

package_commit=$(git -c user.name='OpenCode Roles CI' -c user.email='opencode-roles-ci@noreply.invalid' \
    commit-tree "$tree" "${previous[@]}" -m 'Собрал пакет opencode-roles' -m "Source: $source_commit")
git push origin "$package_commit:$branch"
