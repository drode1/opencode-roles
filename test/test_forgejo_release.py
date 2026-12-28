import importlib.util
import unittest
from pathlib import Path

spec = importlib.util.spec_from_file_location(
    "forgejo_release", Path(__file__).resolve().parents[1] / ".deploy/forgejo-release.py")
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

RELEASE = {"name": "v1.2.3", "body": "notes", "draft": False, "prerelease": False}


class FakeForgejo:
    def __init__(self, tag_after=0):
        self.tag_after = tag_after
        self.release = None
        self.files = {}
        self.writes = []

    def find(self, path):
        if path.startswith("/tags/"):
            return {"commit": {"sha": "abc"}} if self.tag_after <= 0 else None
        return self.release

    def call(self, path, payload=None, method="GET"):
        if path == "/mirror-sync":
            self.tag_after -= 1
            return None
        self.writes.append(method)
        self.release = {"id": 1, "assets": [], **(self.release or {}), **payload}
        return self.release

    def upload(self, release_id, name, content):
        self.writes.append("upload")
        self.files[name] = content
        self.release["assets"].append({"name": name, "browser_download_url": name})

    def read(self, url):
        return self.files[url]


class MirrorTest(unittest.TestCase):
    def run_mirror(self, forgejo, release=RELEASE, content=b"one"):
        module.mirror(forgejo, "v1.2.3", "abc", release, {"a.zip": content}, attempts=3, pause=0)

    def test_creates_once_and_updates_changed_notes(self):
        forgejo = FakeForgejo(tag_after=1)
        self.run_mirror(forgejo)
        self.run_mirror(forgejo)
        self.assertEqual(forgejo.writes, ["POST", "upload"])
        self.run_mirror(forgejo, {**RELEASE, "body": "new", "prerelease": True})
        self.assertEqual(forgejo.writes, ["POST", "upload", "PATCH"])
        self.assertEqual((forgejo.release["body"], forgejo.release["prerelease"]), ("new", True))

    def test_publishes_nothing_without_tag(self):
        forgejo = FakeForgejo(tag_after=99)
        with self.assertRaises(RuntimeError):
            self.run_mirror(forgejo)
        self.assertEqual(forgejo.writes, [])

    def test_keeps_different_published_file(self):
        forgejo = FakeForgejo()
        self.run_mirror(forgejo)
        with self.assertRaises(RuntimeError):
            self.run_mirror(forgejo, content=b"two")
        self.assertEqual(forgejo.files["a.zip"], b"one")
