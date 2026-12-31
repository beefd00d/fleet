"""Tests for what fleet-remove-access refuses and how it undoes a change. They touch no user, container or service of the machine."""

import base64
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import pwd
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock

ROLES = pathlib.Path(__file__).parents[2]


def load(name, path):
    loader = importlib.machinery.SourceFileLoader(name, str(path))
    module = importlib.util.module_from_spec(importlib.util.spec_from_loader(name, loader))
    loader.exec_module(module)
    return module


sys.dont_write_bytecode = True
access = load("fleet_remove_access", ROLES / "remove_access/files/fleet-remove-access")
audit = load("fleet_audit", ROLES / "audit/files/fleet-audit")

HOSTILE_COMMENT = "evil $(touch /tmp/owned) {{ 7*7 }}"
OWN_NAME = pwd.getpwuid(os.getuid()).pw_name
ANOTHER_USER = "nobody"


def make_key(number, comment):
    blob = b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + bytes([number]) * 32
    return f"ssh-ed25519 {base64.b64encode(blob).decode()} {comment}"


ADMIN_KEY, STRANGE_KEY, DOKPLOY_KEY = make_key(1, "owner"), make_key(2, HOSTILE_COMMENT), make_key(3, "dokploy")


class Folder(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.folder = pathlib.Path(temporary.name).resolve()

    def assert_refused(self, text, work):
        with self.assertRaises(access.Refusal) as caught:
            work()
        self.assertIn(text, str(caught.exception))


class Keys(Folder):
    def setUp(self):
        super().setUp()
        self.path = self.folder / "authorized_keys"
        self.text = f"# {STRANGE_KEY}\n{ADMIN_KEY}\nfrom=\"192.0.2.1\" {STRANGE_KEY}\n{DOKPLOY_KEY}\n"
        self.path.write_text(self.text)
        self.path.chmod(0o640)

    def open(self, key, admin=ANOTHER_USER, **changes):
        request = {
            "user": "root", "path": str(self.path), "fingerprints": [access.read_fingerprint(key)],
            "admin_user": admin, "protected_keys": [ADMIN_KEY], **changes,
        }
        return access.Key(request)

    def test_reads_keys_as_the_audit_does(self):
        self.assertEqual(access.KEY_LINE.pattern, audit.KEY_LINE.pattern)

    def test_takes_out_one_key_and_puts_it_back(self):
        target = self.open(STRANGE_KEY)
        changes, _, saved = target.plan()
        self.assertEqual(len(changes), 1)
        self.assertIn(HOSTILE_COMMENT, changes[0])
        target.change(saved)
        self.assertEqual(self.path.read_text(), f"# {STRANGE_KEY}\n{ADMIN_KEY}\n{DOKPLOY_KEY}\n")
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o640)
        self.assertEqual(target.plan()[0], [])
        target.undo(saved)
        self.assertEqual(self.path.read_text(), self.text)

    def test_undo_keeps_what_somebody_added_meanwhile(self):
        target = self.open(STRANGE_KEY)
        saved = target.plan()[2]
        target.change(saved)
        other = make_key(4, "later")
        with self.path.open("a") as file:
            file.write(other)
        target.undo(saved)
        text = self.path.read_text()
        self.assertIn(f"{other}\n", text)
        self.assertEqual(text.count(STRANGE_KEY), 2)

    def test_keeps_the_keys_that_have_to_stay(self):
        self.assert_refused("log in as", self.open(ADMIN_KEY, admin=OWN_NAME).plan)
        self.assert_refused("Dokploy", self.open(DOKPLOY_KEY, admin=OWN_NAME).plan)
        # The same key at another user is only the one of the setup.
        self.assertTrue(self.open(ADMIN_KEY).plan()[0])

    def test_never_writes_through_a_link(self):
        target = self.open(STRANGE_KEY)
        saved = target.plan()[2]
        victim = self.folder / "victim"
        victim.write_text("stays")
        self.path.unlink()
        self.path.symlink_to(victim)
        with self.assertRaises(OSError):
            access.KeyFile(f"{self.folder}/other/../authorized_keys/x")
        opened = access.KeyFile(str(self.folder / "authorized_keys2"))
        opened.name = "authorized_keys"
        with self.assertRaises(OSError):
            opened.read()
        opened.write(saved["rest"], os.getuid(), os.getgid(), 0o600)
        self.assertEqual(victim.read_text(), "stays")


class Users(unittest.TestCase):
    def test_keeps_the_users_that_have_to_stay(self):
        for name in ("root", "alex"):
            with self.subTest(name), self.assertRaises(access.Refusal):
                access.User({"name": name, "admin_user": "alex"}).plan()

    def test_a_user_that_is_gone_changes_nothing(self):
        changes, notes, _ = access.User({"name": "x$(id)", "admin_user": "alex"}).plan()
        self.assertEqual(changes, [])
        self.assertIn("There is no user", notes[0])

    def test_undo_gives_back_what_the_user_had(self):
        saved = {"shell": "/bin/bash", "expires": "", "was_locked": False, "had_password": True, "groups": ["root", "gone"]}
        with mock.patch.object(access, "run") as run:
            access.User({"name": ANOTHER_USER, "admin_user": "alex"}).undo(saved)
            access.User({"name": ANOTHER_USER, "admin_user": "alex"}).undo({**saved, "was_locked": True})
        first, second = (call.args[0] for call in run.call_args_list)
        self.assertEqual(
            first,
            ["usermod", "--unlock", "--expiredate", "", "--shell", "/bin/bash", "--groups", "root", "--", ANOTHER_USER],
        )
        self.assertNotIn("--unlock", second)


class Containers(unittest.TestCase):
    def plan(self, name="web", labels=None, port=8088, **settings):
        details = {
            "Name": f"/{name}", "Id": "abc", "State": {"Running": True},
            "Config": {"Labels": labels or {}, "Image": "example/web:1"},
            "HostConfig": {"RestartPolicy": {"Name": "on-failure", "MaximumRetryCount": 3}, **settings},
            "NetworkSettings": {"Ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8088"}], "443/tcp": None}},
        }
        answer = subprocess.CompletedProcess([], 0, json.dumps([details]), "")
        with mock.patch.object(access, "run", return_value=answer), mock.patch.object(access.os.path, "exists", return_value=True):
            return access.Container({"name": name, "protocol": "tcp", "port": port}).plan()

    def test_stops_and_remembers_the_policy(self):
        changes, _, saved = self.plan()
        self.assertEqual(len(changes), 2)
        self.assertEqual(saved, {"id": "abc", "policy": "on-failure:3", "was_running": True})
        self.assertEqual(self.plan(port=9)[0], [])

    def test_leaves_what_somebody_else_manages(self):
        for case in (
            {"labels": {"com.docker.swarm.service.name": "web"}},
            {"name": "dokploy-traefik"},
            {"labels": {"com.docker.compose.project.working_dir": "/etc/dokploy/compose/web"}},
            {"AutoRemove": True},
        ):
            with self.subTest(case), self.assertRaises(access.Refusal):
                self.plan(**case)


class SshServers(unittest.TestCase):
    def plan(self, port=2222, units=(), process_unit="session-1.scope", processes="pid=77", program="sshd", is_ssh=True):
        answer = subprocess.CompletedProcess([], 0, f"LISTEN {processes}", "")
        with mock.patch.object(access, "run", return_value=answer), \
                mock.patch.object(access, "read_unit", return_value=process_unit), \
                mock.patch.object(access, "read_program", return_value=program), \
                mock.patch.object(access, "starts_ssh", return_value=is_ssh), \
                mock.patch.object(access, "read_unit_state", return_value={"is_active": True, "is_enabled": True}):
            return access.SshServer({"port": port, "units": list(units), "ssh_port": 5822}).plan()

    def test_keeps_the_way_in(self):
        for case in ({"port": 5822}, {"units": ["ssh.service"]}, {"process_unit": "ssh.service"}, {"processes": "pid=1"}):
            with self.subTest(case), self.assertRaises(access.Refusal):
                self.plan(**case)

    def test_knows_the_servers_of_the_audit(self):
        self.assertEqual(access.SSH_SERVERS, audit.SSH_SERVERS)

    def test_never_stops_what_only_leads_to_an_ssh_server(self):
        for case in (
            {"program": "docker-proxy", "process_unit": "docker.service"}, {"program": "nginx", "process_unit": "nginx.service"},
            {"process_unit": "docker-0123.scope"}, {"processes": "pid=1", "units": ["web.socket"], "is_ssh": False},
        ):
            with self.subTest(case), self.assertRaises(access.Refusal):
                self.plan(**case)
        # The server that a user or a schedule has started ends, and not all else of that user.
        for unit in ("user@1000.service", "cron.service"):
            saved = self.plan(process_unit=unit, is_ssh=False)[2]
            self.assertEqual((list(saved["units"]), saved["processes"]), ([], [77]))

    def test_says_when_the_port_stays_open(self):
        still = subprocess.CompletedProcess([], 0, "LISTEN", "")
        with mock.patch.object(access, "run", return_value=still), mock.patch.object(access.time, "sleep"), \
                self.assertRaises(access.Refusal):
            access.SshServer({"port": 2222, "units": [], "ssh_port": 5822}).change({"units": {}, "processes": []})

    def test_ends_only_what_is_no_service(self):
        self.assertEqual(self.plan()[2]["processes"], [77])
        saved = self.plan(process_unit="other.service", units=["bad name; reboot"])[2]
        self.assertEqual((list(saved["units"]), saved["processes"]), (["other.service"], []))


class Undo(Folder):
    def setUp(self):
        super().setUp()
        for name, value in {
            "STATE_FOLDER": self.folder / "undo", "STATE": self.folder / "undo/state.json",
            "KEPT_FOLDER": self.folder / "kept", "UNIT_FOLDER": self.folder, "run": mock.Mock(),
        }.items():
            patch = mock.patch.object(access, name, value if name == "run" else str(value))
            patch.start()
            self.addCleanup(patch.stop)
        self.path = self.folder / "authorized_keys"
        self.path.write_text(f"{ADMIN_KEY}\n{STRANGE_KEY}\n")
        self.before = self.path.read_text()
        self.request = {
            "kind": "key", "user": "root", "path": str(self.path), "fingerprints": [access.read_fingerprint(STRANGE_KEY)],
            "admin_user": ANOTHER_USER, "protected_keys": [],
        }

    def test_waits_and_then_undoes(self):
        access.apply(self.request, 5)
        self.assertNotIn(STRANGE_KEY, self.path.read_text())
        self.assertEqual(access.undo(False), {"undone": False})
        self.assert_refused("waits for its undo", lambda: access.apply(self.request, 5))
        with mock.patch.object(access.time, "time", return_value=time.time() + 299):
            self.assertEqual(access.undo(False), {"undone": True, "problem": None})
        self.assertEqual(self.path.read_text(), self.before)
        self.assertIsNotNone(access.describe_status()["last_undone"])

    def test_gives_up_in_the_end_but_never_for_the_admin_user(self):
        for user, gives_up in (("root", True), (ANOTHER_USER, False)):
            with self.subTest(user):
                access.apply({**self.request, "kind": "key", "user": user, "admin_user": ANOTHER_USER}, 5)
                late = time.clock_gettime(time.CLOCK_BOOTTIME) + 300 + access.UNDO_TRY_SECONDS + 1
                with mock.patch.object(access.Key, "undo", side_effect=OSError("full")):
                    with mock.patch.object(access, "seconds_left", return_value=0), self.assertRaises(OSError):
                        access.undo(False)
                    with mock.patch.object(access, "seconds_left", return_value=0), \
                            mock.patch.object(access, "read_boot", return_value=(access.read_boot()[0], late)):
                        if gives_up:
                            self.assertEqual(access.undo(False), {"undone": True, "problem": "full"})
                            self.assertEqual(access.describe_status()["last_problem"], "full")
                        else:
                            with self.assertRaises(OSError):
                                access.undo(False)
                self.assertEqual(access.describe_status()["armed"], not gives_up)
                self.path.write_text(self.before)

    def test_a_folder_that_is_gone_does_not_keep_the_undo_waiting(self):
        folder = self.folder / "ssh"
        folder.mkdir()
        (folder / "keys").write_text(self.before)
        access.apply({**self.request, "path": str(folder / "keys")}, 5)
        (folder / "keys").unlink()
        folder.rmdir()
        self.assertTrue(access.undo(True)["undone"])

    def test_a_restart_does_not_make_the_wait_longer(self):
        state = {"boot": "another", "wall_until": time.time() + 100, "seconds": 300, "running_until": 10**9}
        self.assertLessEqual(access.seconds_left(state), 100)

    def test_a_confirmed_change_stays(self):
        access.apply(self.request, 5)
        self.assertTrue(access.confirm()["confirmed"])
        self.assertEqual(access.undo(True), {"undone": False})
        self.assertNotIn(STRANGE_KEY, self.path.read_text())
        with self.assertRaises(SystemExit) as caught:
            access.confirm()
        self.assertEqual(caught.exception.code, access.NOT_ARMED)

    def test_changes_nothing_without_an_undo(self):
        access.run.side_effect = access.Refusal("no systemd")
        with mock.patch.object(access, "take_timer_away"):
            self.assert_refused("Nothing was changed", lambda: access.apply(self.request, 5))
        self.assertEqual(self.path.read_text(), self.before)
        self.assertFalse(access.describe_status()["armed"])


if __name__ == "__main__":
    unittest.main()
