#!/usr/bin/env bash
set -euo pipefail

ROOT=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
CONFIG="$ROOT/.version-bump.json"
MANIFEST="$ROOT/.deploy/version-manifest.py"

: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${GITHUB_REF_NAME:?GITHUB_REF_NAME is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_API_URL:?GITHUB_API_URL is required}"
: "${GITHUB_TOKEN:?GITHUB_TOKEN is required}"

log() { printf '%s\n' "$*" >&2; }
die() { log "Ошибка: $*"; exit 1; }

cd "$ROOT"
[[ $(git rev-parse HEAD) == "$GITHUB_SHA" ]] || die 'HEAD не совпадает с проверенным коммитом'
git config user.name 'github-actions[bot]'
git config user.email '41898282+github-actions[bot]@users.noreply.github.com'

current_version=$(python3 "$MANIFEST" version "$ROOT" "$CONFIG")
next_patch() { python3 "$MANIFEST" next-patch "$ROOT" "$CONFIG"; }

tag_commit() {
  local tag=$1
  git ls-remote --tags origin "refs/tags/$tag" "refs/tags/$tag^{}" |
    awk -v plain="refs/tags/$tag" -v peeled="refs/tags/$tag^{}" \
      '$2 == peeled {commit=$1} $2 == plain {raw=$1} END {if (commit != "") print commit; else print raw}'
}

# Тег, отправленный встроенным токеном, не запускает workflow, поэтому выпуск запускается явно.
dispatch_release() {
  local tag=$1
  curl -fsS --output /dev/null \
    --request POST \
    --header "Authorization: Bearer ${GITHUB_TOKEN}" \
    --header 'Accept: application/vnd.github+json' \
    --data "{\"ref\":\"${GITHUB_REF_NAME}\",\"inputs\":{\"tag\":\"${tag}\"}}" \
    "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/workflows/github-release.yml/dispatches"
  log "Запустил выпуск ${tag}"
}

publish_tag() {
  local version=$1
  local ref=$2
  local tag="v${version}"
  local existing
  existing=$(tag_commit "$tag")
  if [[ -n $existing ]]; then
    [[ $existing == "$ref" ]] || die "тег ${tag} уже указывает на другой коммит"
  else
    git tag -a "$tag" "$ref" -m "Релиз ${tag}"
    git push origin "refs/tags/${tag}"
  fi
  dispatch_release "$tag"
}

# Повторный запуск упавшего release-job может увидеть уже отправленный bump-коммит.
remote_main=$(git ls-remote --exit-code origin refs/heads/main | cut -f1)
if [[ $remote_main != "$GITHUB_SHA" ]]; then
  git fetch --no-tags origin refs/heads/main
  remote_main=$(git rev-parse FETCH_HEAD)
  read -r commit parent extra < <(git rev-list --parents -n 1 "$remote_main")
  subject=$(git show -s --format=%s "$remote_main")
  candidate_version=$(git show "${remote_main}:.version-bump.json" | python3 -c 'import json, sys; print(json.load(sys.stdin)["version"])')
  expected_next=$(next_patch)
  if [[ $commit == "$remote_main" && $parent == "$GITHUB_SHA" && -z ${extra:-} &&
        "$subject" == "Подготовил выпуск v${candidate_version} [skip ci]" &&
        ( $candidate_version == "$current_version" || $candidate_version == "$expected_next" ) ]]; then
    publish_tag "$candidate_version" "$remote_main"
    exit 0
  fi
  log 'В main появился другой коммит; пропускаю устаревший выпуск'
  exit 0
fi

current_tag_ref=$(tag_commit "v${current_version}")
if [[ $current_tag_ref == "$GITHUB_SHA" ]]; then
  publish_tag "$current_version" "$GITHUB_SHA"
  exit 0
fi

version=$current_version
if [[ -n $current_tag_ref ]]; then
  version=$(next_patch)
  next_tag_ref=$(tag_commit "v${version}")
  [[ -z $next_tag_ref ]] || die "тег v${version} уже занят"
  "$ROOT/.deploy/bump-version.sh" "$version"
fi

npm run bundle --if-present
mapfile -d '' -t stage_paths < <(python3 "$MANIFEST" paths "$ROOT" "$CONFIG")
for path in "${stage_paths[@]}"; do
  [[ -e $path ]] || die "не найден файл выпуска: ${path}"
  git add -f -- "$path"
done

release_ref=$GITHUB_SHA
if ! git diff --cached --quiet; then
  git commit -m "Подготовил выпуск v${version} [skip ci]"
  release_ref=$(git rev-parse HEAD)
  git push origin "${release_ref}:refs/heads/main"
fi

publish_tag "$version" "$release_ref"
