import json
from pathlib import Path
import tempfile
import unittest

from server_roles import edit, resolve


class RoleChains(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "opencode.json"
        self.doc = {"plugins": [{"package": "opencode-roles-server", "options": {
            "roles": {"root": ["p/a:low"], "other": ["p/b"]}, "agentRoles": {"build": "root"},
            "fallback": False}}], "other": "private"}
        self.path.write_text(json.dumps(self.doc))
        self.path.chmod(0o600)
        self.draft = edit(self.path)

    def test_unified_package_and_duplicate(self):
        item = self.doc["plugins"][0]
        self.doc["plugins"] = [dict(item, package="git+ssh://git@example.org/org/opencode-roles.git#v0.5.9")]
        self.path.write_text(json.dumps(self.doc))
        self.assertEqual(edit(self.path)["entries"], self.draft["entries"])
        self.doc["plugins"].append(item)
        self.path.write_text(json.dumps(self.doc))
        with self.assertRaisesRegex(ValueError, "config"):
            edit(self.path)

    def test_chain_and_conflict(self):
        draft = self.draft
        self.assertNotIn("private", json.dumps(draft))
        draft["entries"][1] = dict(name="other", source="root")
        draft["entries"].append(dict(name="linked", source="other"))
        updated = edit(self.path, draft)
        self.assertEqual(edit(self.path), updated)
        with self.assertRaisesRegex(ValueError, "conflict"):
            edit(self.path, draft)
        updated["entries"][0]["models"] = ["p/a:high", "p/c"]
        edit(self.path, updated)
        doc = json.loads(self.path.read_text())
        self.assertEqual(doc["other"], "private")
        options = doc["plugins"][0]["options"]
        self.assertFalse(options["fallback"])
        self.assertEqual(options["roles"]["linked"], ["p/a:high", "p/c"])
        self.assertEqual(options["agentRoles"], {"build": "root"})
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)

    def test_rejected_drafts_leave_config_intact(self):
        before = self.path.read_bytes()
        for entries in [
            [dict(name="other", models=["p/b"])],
            [dict(name="root", source="a"), dict(name="a", source="root")],
            [dict(name="root", source="absent")],
            [dict(name="root", models=[], source="other")],
            [dict(name="root", models=[])],
            [dict(name="root", models=["bad"])],
        ]:
            with self.assertRaises(ValueError):
                edit(self.path, dict(self.draft, entries=entries))
            self.assertEqual(self.path.read_bytes(), before)
        with self.assertRaises(ValueError):
            resolve([dict(name="off", models=["p/root"])])

    def test_external_edit(self):
        self.path.write_bytes(self.path.read_bytes()+b"\n")
        with self.assertRaisesRegex(ValueError, "conflict"):
            edit(self.path, self.draft)

    def test_owner_readable_config_keeps_mode_and_rejects_shared_write(self):
        self.path.chmod(0o644)
        draft = edit(self.path)
        self.assertEqual(draft["entries"], self.draft["entries"])
        draft["entries"][0]["models"] = ["p/a:high"]
        edit(self.path, draft)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o644)
        self.assertEqual(json.loads(self.path.read_text())["plugins"][0]["options"]["roles"]["root"], ["p/a:high"])
        for mode in (0o664, 0o666, 0o620):
            self.path.chmod(mode)
            with self.assertRaisesRegex(ValueError, "unsafe"):
                edit(self.path)

    def test_rename_agent_mapping_and_unlink(self):
        self.draft["entries"][0]["name"] = "new"
        self.draft["agentRoles"] = {"build": "new", "reviewer": "other"}
        saved = edit(self.path, self.draft)
        self.assertEqual(edit(self.path)["agentRoles"], self.draft["agentRoles"])
        saved["agentRoles"] = {}
        edit(self.path, saved)
        self.assertEqual(edit(self.path)["agentRoles"], {})
