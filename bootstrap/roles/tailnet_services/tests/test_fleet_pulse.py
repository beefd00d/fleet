"""Tests for the program that runs Pulse through Dokploy and makes its tokens, against made-up answers of both."""

import base64
import fcntl
import importlib.machinery
import importlib.util
import json
import pathlib
import stat
import tempfile
import unittest
from unittest import mock

PROGRAM = pathlib.Path(__file__).parents[1] / "files" / "fleet-pulse"
LOADER = importlib.machinery.SourceFileLoader("fleet_pulse", str(PROGRAM))
IMAGE = "rcourtman/pulse:1.2.3@sha256:" + "a" * 64
COMPOSE = f"services:\n  pulse:\n    image: {IMAGE}\n"
BOOTSTRAP_TOKEN = "b" * 48
ADDRESSES = {"address": "http://172.20.0.1:7655", "agent_address": "https://pulse.example.ts.net"}


def load():
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_pulse", LOADER))
    LOADER.exec_module(module)
    return module


class FakeServices:
    """Dokploy with one API key, and a Pulse that knows its admin and its tokens."""

    def __init__(self):
        self.projects, self.calls, self.running = [], [], ""
        self.password, self.tokens, self.count = None, [], 0
        self.deployments, self.deployment_ends = [], "done"

    def request(self, url, headers, body=None, method=None):
        path = url.split("/api/", 1)[1]
        self.calls.append(path)
        return self.dokploy(path, headers, body) if ":3000" in url else self.pulse(path, headers, body, method)

    def dokploy(self, path, headers, body):
        if headers["x-api-key"] != "right-key":
            return 401, None
        if path == "project.create":
            self.projects.append({"name": body["name"], "environments": [{"environmentId": "e1", "compose": []}]})
            return 200, {"environment": {"environmentId": "e1"}}
        if path == "compose.create":
            self.projects[0]["environments"][0]["compose"].append({"name": body["name"], "composeId": "c1"})
            return 200, {"composeId": "c1"}
        if path == "compose.update":
            self.compose = body["composeFile"]
        if path == "compose.deploy":
            self.deployments.append({"deploymentId": f"d{len(self.deployments)}", "status": self.deployment_ends})
            if self.deployment_ends == "done":
                self.running = next(line.split("image: ")[1] for line in self.compose.splitlines() if "image: " in line)
        if path == "compose.one?composeId=c1":
            return 200, {"deployments": list(self.deployments)}
        return 200, self.projects

    def pulse(self, path, headers, body, method):
        if path == "health":
            return 200 if self.running else 0, {}
        if path == "security/quick-setup":
            if headers["X-Setup-Token"] != BOOTSTRAP_TOKEN or self.password:
                return 401, None
            self.password = body["password"]
            self.tokens = [{"id": "t0", "name": "Primary token", "scopes": ["*"]}]
            return 200, {}
        login = "Basic " + base64.b64encode(f"admin:{self.password}".encode()).decode()
        if not self.password or headers.get("Authorization") != login:
            return 401, None
        if method == "DELETE":
            self.tokens = [token for token in self.tokens if token["id"] != path.split("/")[-1]]
            return 204, None
        if body is None:
            return 200, {"tokens": [dict(token) for token in self.tokens]}
        self.count += 1
        record = {"id": f"t{self.count}", **body}
        self.tokens.append(record)
        return 200, {"token": f"secret-{self.count}", "record": record}

    def run(self, command, **_):
        if command[:2] == ["docker", "exec"]:
            return mock.Mock(returncode=0, stdout="" if self.password else f"Token: {BOOTSTRAP_TOKEN} \n")
        return mock.Mock(returncode=0 if self.running else 1, stdout=f"true {self.running}\n")


class FleetPulse(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.program, self.services = load(), FakeServices()
        self.program.STATE_FILE = str(self.folder / "private/pulse.json")
        self.program.AGENT_TOKEN_FILE = str(self.folder / "private/pulse-agent-token")
        self.program.HANDOVER_FILE = str(self.folder / "status/pulse.json")
        self.program.request = self.services.request
        for patch in (mock.patch.object(self.program.subprocess, "run", self.services.run),
                      mock.patch.object(self.program.os, "fchown"),
                      mock.patch.object(self.program, "START_SECONDS", 0),
                      mock.patch.object(self.program, "RESTART_SECONDS", 0)):
            patch.start()
            self.addCleanup(patch.stop)
        # The tests do not run as root, so the owner is the one who runs them.
        self.program.FLEET_USER = self.program.os.getuid()

    def deploy(self, key="", compose=COMPOSE):
        return self.program.deploy({"compose": compose, "dokploy_key": key})

    def handover(self):
        return json.loads((self.folder / "status/pulse.json").read_text())

    def test_deploys_once(self):
        self.assertEqual(self.deploy("right-key"), (True, []))
        self.services.calls.clear()
        self.assertEqual(self.deploy(), (False, []))
        self.assertEqual(self.deploy("right-key"), (False, []))
        self.assertEqual(set(self.services.calls), {"health"})

    def test_uses_the_service_that_is_there(self):
        self.deploy("right-key")
        changed = COMPOSE + "    mem_limit: 1g\n"
        self.assertTrue(self.deploy("right-key", changed)[0])
        self.assertEqual(self.services.calls.count("compose.create"), 1)
        self.assertEqual(self.services.compose, changed)

    def test_says_what_is_missing_without_a_key(self):
        with self.assertRaisesRegex(self.program.Problem, "--pulse"):
            self.deploy()
        with self.assertRaisesRegex(self.program.Problem, "does not accept the API key"):
            self.deploy("wrong-key")
        self.deploy("right-key")
        changed, notes = self.deploy(compose=COMPOSE + "    mem_limit: 1g\n")
        self.assertFalse(changed)
        self.assertRegex(notes[0], "Nothing was changed. Run install.sh with --pulse")
        self.services.running = ""
        changed, notes = self.deploy()
        self.assertFalse(changed)
        self.assertRegex(notes[0], "Pulse is stopped")

    def test_does_not_take_the_old_container_for_the_new_one(self):
        self.deploy("right-key")
        self.services.deployment_ends = "error"
        changed = COMPOSE + "    mem_limit: 1g\n"
        for _ in range(2):
            with self.assertRaisesRegex(self.program.Problem, "could not deploy Pulse"):
                self.deploy("right-key", changed)
        self.services.deployment_ends = "running"
        with self.assertRaisesRegex(self.program.Problem, "did not deploy Pulse in 10 minutes"):
            self.deploy("right-key", changed)

    def test_leaves_no_token_that_may_do_everything(self):
        self.assertEqual(self.program.access(ADDRESSES), (True, []))
        self.assertEqual({token["name"]: token["scopes"] for token in self.services.tokens}, dict(self.program.SCOPES.values()))
        handover = self.handover()
        self.assertEqual((handover["address"], handover["agentAddress"]), tuple(ADDRESSES.values()))
        self.assertNotEqual(handover["readToken"], handover["setupToken"])
        self.assertNotIn(handover["readToken"], (self.folder / "private/pulse-agent-token").read_text())
        self.assertEqual(stat.S_IMODE((self.folder / "status/pulse.json").stat().st_mode), 0o400)
        self.assertEqual(stat.S_IMODE((self.folder / "private/pulse.json").stat().st_mode), 0o600)

    def test_a_second_run_changes_nothing(self):
        self.program.write_private(self.program.STATE_FILE, "{}")
        with mock.patch.object(self.program, "write_private", self.without_owner()):
            self.program.access(ADDRESSES)
            before = self.handover()
            self.assertEqual(self.program.access(ADDRESSES), (False, []))
            self.assertEqual(self.handover(), before)

    def without_owner(self):
        write = self.program.write_private
        return lambda path, text, owner=0, mode=0o600: write(path, text, self.program.FLEET_USER, mode)

    def test_replaces_a_token_that_was_revoked(self):
        self.program.access(ADDRESSES)
        before = self.handover()
        self.services.tokens = [token for token in self.services.tokens if token["name"] != "fleet-read"]
        self.assertTrue(self.program.access(ADDRESSES)[0])
        self.assertNotEqual(self.handover()["readToken"], before["readToken"])
        self.assertEqual(self.handover()["setupToken"], before["setupToken"])

    def test_goes_on_after_it_was_cut_off_before_the_first_setup(self):
        self.program.save_state({"admin_password": "never-used"})
        self.assertTrue(self.program.access(ADDRESSES)[0])

    def test_says_so_when_the_password_was_changed_or_lost(self):
        self.program.access(ADDRESSES)
        self.services.password = "another"
        with self.assertRaisesRegex(self.program.Problem, "does not accept the password"):
            self.program.access(ADDRESSES)
        self.program.save_state({})
        with self.assertRaisesRegex(self.program.Problem, "has an admin already"):
            self.program.access(ADDRESSES)


class LockTest(unittest.TestCase):
    """fleet-pulse-backup stops Pulse and moves its data, and nothing may be deployed meanwhile."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.program = load()
        self.program.LOCK_FILE = str(self.folder / "lock")
        self.program.BACKUP_JOURNAL_FILE = str(self.folder / "journal")
        self.program.deploy = lambda _: "locked" if self.is_locked() else "open"
        self.program.access = self.program.deploy

    def is_locked(self):
        with open(self.program.LOCK_FILE, "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return True
        return False

    def test_takes_the_lock_unless_the_caller_has_it(self):
        self.assertEqual([self.program.run_command(name, {}) for name in ("deploy", "access")], ["locked", "locked"])
        self.assertEqual(self.program.run_command("access", {"is_locked": True}), "open")

    def test_refuses_only_while_the_data_is_not_back(self):
        for journal, is_refused in (
            ({"action": "backup"}, False), ({"action": "restore", "phase": "starting"}, False), ({"action": "restore", "phase": "replacing"}, True),
        ):
            (self.folder / "journal").write_text(json.dumps(journal))
            if is_refused:
                self.assertRaisesRegex(self.program.Problem, "was cut off", self.program.run_command, "deploy", {})
            else:
                self.assertEqual(self.program.run_command("deploy", {}), "locked")


if __name__ == "__main__":
    unittest.main()
