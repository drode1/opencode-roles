#!/usr/bin/env python3
"""Копирует ветки, теги и релизы GitHub в Forgejo без принудительных обновлений и удалений.

Запуск: mirror-from-github.py <bare-клон GitHub>
"""
import base64
import hashlib
import json
import os
import subprocess
import sys
import urllib.parse
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def github_releases(repository):
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repository}/releases?per_page=100&page={page}"
        with urllib.request.urlopen(url, timeout=60) as response:
            batch = json.load(response)
        yield from (release for release in batch if not release["draft"])
        if len(batch) < 100:
            return
        page += 1


def main(source):
    server = os.environ["FORGEJO_URL"].rstrip("/")
    repository = os.environ["FORGEJO_REPOSITORY"]
    token = os.environ["FORGEJO_TOKEN_VALUE"]
    git_url = os.environ["FORGEJO_GIT_URL"]
    api = f"{server}/api/v1/repos/{repository}"
    opener = urllib.request.build_opener(NoRedirect)
    errors = []

    def forgejo(path, data=None, content_type="application/json"):
        headers = {"Authorization": f"token {token}"}
        if data is not None:
            headers["Content-Type"] = content_type
        request = urllib.request.Request(api + path, data=data, headers=headers)
        with opener.open(request, timeout=120) as response:
            return json.load(response)

    def forgejo_list(path):
        page, items = 1, []
        while batch := forgejo(f"{path}?limit=50&page={page}"):
            items += batch
            page += 1
        return items

    env = dict(os.environ)
    if git_url.startswith("https://"):
        basic = base64.b64encode(f"x-access-token:{token}".encode()).decode()
        env.update(GIT_CONFIG_COUNT="1", GIT_CONFIG_KEY_0=f"http.{server}/.extraHeader",
                   GIT_CONFIG_VALUE_0=f"Authorization: basic {basic}")
    # Без "+" и --prune: переписанная ветка или сдвинутый тег отклоняются, остальные refs проходят.
    push = subprocess.run(["git", "-C", source, "push", "--porcelain", git_url,
                           "refs/heads/*:refs/heads/*", "refs/tags/*:refs/tags/*"], env=env)
    if push.returncode:
        errors.append("git push отклонил часть refs")

    tags = {tag["name"]: tag["commit"]["sha"] for tag in forgejo_list("/tags")}
    releases = {release["tag_name"]: release for release in forgejo_list("/releases")}
    for release in sorted(github_releases(os.environ["SOURCE_REPOSITORY"]), key=lambda r: r["created_at"]):
        tag = release["tag_name"]
        commit = subprocess.run(["git", "-C", source, "rev-parse", f"refs/tags/{tag}^{{commit}}"],
                                capture_output=True, text=True).stdout.strip()
        # Релиз без тега создал бы тег на main, поэтому сначала сверяется коммит.
        if not commit or tags.get(tag) != commit:
            errors.append(f"{tag}: тег в Forgejo не совпадает с GitHub")
            continue
        target = releases.get(tag)
        if target is None:
            target = forgejo("/releases", json.dumps({
                "tag_name": tag, "name": release["name"] or tag,
                "body": release["body"] or "", "prerelease": release["prerelease"],
            }).encode())
            print(f"создан релиз {tag}")
        sizes = {asset["name"]: asset["size"] for asset in target["assets"]}
        for asset in release["assets"]:
            name = asset["name"]
            if name in sizes:
                if sizes[name] != asset["size"]:
                    errors.append(f"{tag}: файл {name} отличается по размеру")
                continue
            with urllib.request.urlopen(asset["browser_download_url"], timeout=120) as response:
                content = response.read()
            digest = asset.get("digest")
            if len(content) != asset["size"] or (digest and digest != "sha256:" + hashlib.sha256(content).hexdigest()):
                errors.append(f"{tag}: файл {name} скачан с ошибкой")
                continue
            boundary = uuid.uuid4().hex
            body = (f'--{boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="{name}"\r\n'
                    "Content-Type: application/octet-stream\r\n\r\n").encode() + content + f"\r\n--{boundary}--\r\n".encode()
            forgejo(f"/releases/{target['id']}/assets?name={urllib.parse.quote(name)}", body,
                    f"multipart/form-data; boundary={boundary}")
            print(f"загружен файл {tag}/{name}")

    for error in errors:
        print(f"Ошибка: {error}", file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1]))
