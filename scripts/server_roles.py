#!/usr/bin/python3 -I
"""Edit only the local Roles Server chains; never return the rest of the config."""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile


def unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate")
    return result


def resolve(entries):
    roles = {}
    for item in entries:
        name = item["name"]
        if (not re.fullmatch(r"[\w.-]{1,80}", name) or name in roles
                or name in {"__proto__", "constructor", "prototype", "off"}):
            raise ValueError("name")
        if set(item) == {"name", "models"}:
            models = item["models"]
            if not isinstance(models, list) or not models:
                raise ValueError("empty")
            for model in models:
                if not re.fullmatch(r"[^/\s:#]+/(?!/)[^\s:#]+(?::[^\s/:#]+)?", model):
                    raise ValueError("model")
                if "@" in model.split("/", 1)[1].lstrip("@"):
                    raise ValueError("model")
            if len(models) != len(set(models)):
                raise ValueError("model")
            roles[name] = models
        elif set(item) == {"name", "source"} and isinstance(item["source"], str):
            roles[name] = item["source"]
        else:
            raise ValueError("exclusive")
    if not roles:
        raise ValueError("empty")
    chains, links = {}, {}
    for name, value in roles.items():
        seen = {name}
        if isinstance(value, str):
            links[name] = value
        while isinstance(value, str):
            if value in seen or value not in roles:
                raise ValueError("cycle")
            seen.add(value)
            value = roles[value]
        chains[name] = value
    return chains, links


def atomic(path, data, mode=0o600):
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".roles-server-")
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def edit(path, update=None):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
            or info.st_mode & 0o022 or info.st_nlink != 1):
        raise ValueError("unsafe")
    with path.open("rb") as stream:
        fcntl.flock(stream, fcntl.LOCK_EX)
        raw = stream.read()
        doc = json.loads(raw, object_pairs_hook=unique)
        matches = [p["options"] for p in doc["plugins"] if isinstance(p, dict)
                   and re.search(r"(?:^|/)opencode-roles(?:-server)?(?:\.git)?(?:[#@].*)?$", p.get("package", ""))]
        if len(matches) != 1:
            raise ValueError("config")
        opts = matches[0]
        roles = opts["roles"]
        links = opts.get("fleetRoleLinks", {})
        entries = [dict(name=k, source=links[k]) if k in links else dict(name=k, models=v)
                   for k, v in roles.items()]
        if resolve(entries) != (roles, links):
            raise ValueError("conflict")
        revision = hashlib.sha256(raw).hexdigest()
        agents = opts.get("agentRoles", {})
        if update is not None:
            if update["revision"] != revision:
                raise ValueError("conflict")
            entries = update["entries"]
            chains, links = resolve(entries)
            agents = update.get("agentRoles", agents)
            if (not isinstance(agents, dict) or any(not k or k.strip() != k or
                    any(ord(ch) < 32 for ch in k) for k in agents)):
                raise ValueError("inUse")
            if not set(agents.values()).issubset(chains):
                raise ValueError("inUse")
            opts["roles"] = chains
            if agents or "agentRoles" in opts:
                opts["agentRoles"] = agents
            if links:
                opts["fleetRoleLinks"] = links
            else:
                opts.pop("fleetRoleLinks", None)
            data = (json.dumps(doc, ensure_ascii=False, indent=2) + "\n").encode()
            if path.read_bytes() != raw or not os.path.samestat(info, path.lstat()):
                raise ValueError("conflict")
            if raw != data:
                atomic(path.with_name(".roles-server-backup"), raw)
                atomic(path, data, info.st_mode & 0o777)
            revision = hashlib.sha256(data).hexdigest()
        return dict(revision=revision, entries=entries, agentRoles=agents)


if __name__ == "__main__":
    try:
        if sys.argv[1:] not in (["read"], ["save"]):
            raise ValueError("args")
        request = json.load(sys.stdin) if sys.argv[1] == "save" else None
        print(json.dumps(edit(Path.home() / ".config/opencode/opencode.json", request)))
    except Exception as exc:
        print(json.dumps({"error": str(exc) if str(exc) in {"conflict", "inUse", "empty", "cycle", "model", "name"} else "config"}))
        sys.exit(1)
