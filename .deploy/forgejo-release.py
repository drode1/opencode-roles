#!/usr/bin/env python3
"""Переносит релиз GitHub в pull-зеркало Forgejo. Git-данные не отправляет.

Запуск: forgejo-release.py vX.Y.Z
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

API = "https://git.eremezov.ru/api/v1/repos/e.remezov/opencode-roles"
FIELDS = ("name", "body", "draft", "prerelease")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Forgejo:
    def __init__(self, token):
        self.headers = {"Authorization": f"token {token}"}
        self.opener = urllib.request.build_opener(NoRedirect)

    def read(self, url, data=None, method="GET", content_type="application/json"):
        headers = dict(self.headers)
        if data is not None:
            headers["Content-Type"] = content_type
        request = urllib.request.Request(url, data=data, headers=headers, method=method)
        with self.opener.open(request, timeout=120) as response:
            return response.read()

    def call(self, path, payload=None, method="GET"):
        data = None if payload is None else json.dumps(payload).encode()
        body = self.read(API + path, data, method)
        return json.loads(body) if body else None

    def find(self, path):
        try:
            return self.call(path)
        except urllib.error.HTTPError as error:
            if error.code == 404:
                return None
            raise

    def upload(self, release_id, name, content):
        boundary = uuid.uuid4().hex
        head = (f'--{boundary}\r\nContent-Disposition: form-data; name="attachment"; filename="{name}"\r\n'
                "Content-Type: application/octet-stream\r\n\r\n")
        body = head.encode() + content + f"\r\n--{boundary}--\r\n".encode()
        self.read(f"{API}/releases/{release_id}/assets?name={urllib.parse.quote(name)}", body, "POST",
                  f"multipart/form-data; boundary={boundary}")


def mirror(forgejo, tag, revision, release, assets, attempts=30, pause=10):
    """release - поля релиза GitHub, assets - {имя: содержимое}."""
    # Релиз по отсутствующему тегу создал бы тег в Forgejo, поэтому сначала ждём зеркало.
    for attempt in range(attempts):
        found = forgejo.find(f"/tags/{tag}")
        if found and found["commit"]["sha"] == revision:
            break
        if attempt % 6 == 0:
            forgejo.call("/mirror-sync", method="POST")
        time.sleep(pause)
    else:
        raise RuntimeError(f"Forgejo не получил тег {tag} на коммите {revision}")

    wanted = {field: release[field] or "" if field in ("name", "body") else release[field] for field in FIELDS}
    target = forgejo.find(f"/releases/tags/{tag}")
    if target is None:
        target = forgejo.call("/releases", {"tag_name": tag, **wanted}, "POST")
        print(f"Создал релиз {tag}")
    elif any(target[field] != wanted[field] for field in FIELDS):
        forgejo.call(f"/releases/{target['id']}", wanted, "PATCH")
        print(f"Обновил релиз {tag}")

    present = {asset["name"]: asset["browser_download_url"] for asset in target["assets"]}
    for name, content in assets.items():
        if name not in present:
            forgejo.upload(target["id"], name, content)
            print(f"Загрузил {name}")
        elif hashlib.sha256(forgejo.read(present[name])).digest() != hashlib.sha256(content).digest():
            # Опубликованный файл не заменяем: расхождение разбирает человек.
            raise RuntimeError(f"{tag}: файл {name} в Forgejo отличается от GitHub")


def gh(*args):
    return subprocess.run(["gh", *args], check=True, capture_output=True, text=True).stdout


def main(tag):
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise SystemExit("Ожидался тег vX.Y.Z")
    token = os.environ.get("FORGEJO_TOKEN")
    if not token:
        raise SystemExit("Не задан секрет FORGEJO_TOKEN")
    repository = os.environ["GH_REPO"]
    release = json.loads(gh("api", f"repos/{repository}/releases/tags/{tag}"))
    revision = gh("api", f"repos/{repository}/commits/{tag}", "--jq", ".sha").strip()
    with tempfile.TemporaryDirectory() as directory:
        if release["assets"]:
            gh("release", "download", tag, "--dir", directory)
        assets = {path.name: path.read_bytes() for path in Path(directory).iterdir()}
    if set(assets) != {asset["name"] for asset in release["assets"]}:
        raise SystemExit(f"{tag}: скачаны не все файлы релиза")
    mirror(Forgejo(token), tag, revision, release, assets)
    print(f"Релиз {tag} в Forgejo совпадает с GitHub")


if __name__ == "__main__":
    main(sys.argv[1])
