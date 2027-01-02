"""Tests for what fleet-remove-access refuses and how it undoes a change. They touch no user, container or service of the machine."""

import base64
import contextlib
import errno
import importlib.machinery
import importlib.util
import json
import os
import pathlib
import pwd
import shutil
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


@contextlib.contextmanager
def full_disk():
    """No new file can be made, except in /run. What is there already can be written over."""
    real_open = os.open

    def open_present(path, flags, *arguments, **keywords):
        if flags & os.O_CREAT:
            raise OSError(errno.ENOSPC, "No space left on device")
        return real_open(path, flags, *arguments, **keywords)

    with mock.patch.object(access.os, "open", open_present):
        yield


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

    def make_own_folder(self):
        """A user has a folder of keys, and another one belongs to somebody else."""
        own, other = self.folder / "eve", self.folder / "root"
        for folder in (own, other):
            folder.mkdir()
        (own / "authorized_keys").write_text(self.text)
        (other / "authorized_keys").write_text(f"{ADMIN_KEY}\n")
        target = self.open(STRANGE_KEY, path=str(own / "authorized_keys"))
        return own, other, target, target.plan()[2]

    def test_never_follows_a_link_that_came_after_the_plan(self):
        def link_folder(own, other):
            own.rename(self.folder / "away")
            own.symlink_to(other)

        def link_file(own, other):
            (own / "authorized_keys").unlink()
            (own / "authorized_keys").symlink_to(other / "authorized_keys")

        def link_to_nothing(own, other):
            (own / "authorized_keys").unlink()
            (own / "authorized_keys").symlink_to(other / "new")

        for put_link in (link_folder, link_file, link_to_nothing):
            for step in ("reserve", "change", "undo", "release"):
                with self.subTest(f"{put_link.__name__} before {step}"):
                    own, other, target, saved = self.make_own_folder()
                    if step == "undo":
                        target.reserve(saved)
                        target.change(saved)
                    put_link(own, other)
                    with contextlib.suppress(OSError):
                        getattr(target, step)(saved)
                    self.assertEqual((other / "authorized_keys").read_text(), f"{ADMIN_KEY}\n")
                    self.assertEqual([entry.name for entry in other.iterdir()], ["authorized_keys"])
                    for name in ("eve", "root", "away"):
                        path = self.folder / name
                        path.unlink() if path.is_symlink() else shutil.rmtree(path, ignore_errors=True)

    def test_follows_a_link_that_was_there_at_the_plan(self):
        real = self.folder / "real"
        self.path.rename(real)
        self.path.symlink_to(real)
        # The file of another user is not touched, whoever made the link.
        self.assert_refused("belongs to somebody else", self.open(STRANGE_KEY).plan)
        target = self.open(STRANGE_KEY, user=OWN_NAME)
        changes, _, saved = target.plan()
        self.assertIn(str(real), changes[0])
        target.change(saved)
        self.assertNotIn(f'"192.0.2.1" {STRANGE_KEY}', real.read_text())
        target.undo(saved)
        self.assertEqual(real.read_text(), self.text)
        self.assertTrue(self.path.is_symlink())


class Users(unittest.TestCase):
    def test_keeps_the_users_that_have_to_stay(self):
        for name in ("root", "alex"):
            with self.subTest(name), self.assertRaises(access.Refusal):
                access.User({"name": name, "admin_user": "alex"}).plan()

    def test_a_user_that_is_gone_changes_nothing(self):
        changes, notes, _ = access.User({"name": "x$(id)", "admin_user": "alex"}).plan()
        self.assertEqual(changes, [])
        self.assertIn("There is no user", notes[0])

    def test_promises_to_stop_programs_only_when_it_does(self):
        real = access.pwd.getpwnam
        number = real(ANOTHER_USER).pw_uid
        for admin_number, is_stopping in ((number, False), (number + 1, True)):
            admin = mock.Mock(pw_uid=admin_number)
            read = {"getpwnam": lambda name, admin=admin: admin if name == "alex" else real(name)}
            shadow = {"password": "$y$hash", "expires": ""}
            with (
                self.subTest(admin_number),
                mock.patch.multiple(access.pwd, **read),
                mock.patch.object(access, "read_shadow", lambda _name, shadow=shadow: shadow),
            ):
                changes, notes, _ = access.User({"name": ANOTHER_USER, "admin_user": "alex"}).plan()
                self.assertEqual(any("Stops the programs" in change for change in changes), is_stopping)
                self.assertEqual(any("programs are left alone" in note for note in notes), not is_stopping)


class Accounts(Folder):
    """The files of /etc, in a folder of their own."""

    def setUp(self):
        super().setUp()
        for name, value in {
            "ACCOUNTS_FOLDER": self.folder, "ACCOUNTS_SPARES": self.folder / "spares", "ACCOUNTS_LOCK": self.folder / "lock",
        }.items():
            patch = mock.patch.object(access, name, str(value))
            patch.start()
            self.addCleanup(patch.stop)
        (self.folder / "lock").touch()
        self.write("passwd", "root:x:0:0::/root:/bin/bash\n# odd\nnobody:x:99:99::/:/usr/sbin/nologin\nnobody2:x:98:98::/:/usr/sbin/nologin\n")
        self.write("shadow", "root:*:1:0:9:7:::\nnobody:!$y$hash:1:0:9:7::1:\n")
        self.write("group", "sudo:x:27:alex\nempty:x:28:\nother:x:29:nobody\n")
        self.write("gshadow", "sudo:*::alex\nempty:!::\nother:!::nobody\n")
        self.user = access.User({"name": ANOTHER_USER, "admin_user": "alex"})
        self.saved = {"shell": "/bin/bash", "expires": "", "was_locked": False, "had_password": True, "groups": ["sudo", "empty", "gone"]}

    def write(self, name, text):
        (self.folder / name).write_text(text)
        (self.folder / name).chmod(0o640)

    def read(self, name):
        return (self.folder / name).read_text()

    def test_undo_gives_back_what_the_user_had_on_a_full_disk(self):
        self.user.reserve(self.saved)
        self.write("group", self.read("group") + "new:x:30:\n")
        with full_disk(), mock.patch.object(access, "locked_accounts", contextlib.nullcontext):
            self.user.undo(self.saved)
            again = {name: self.read(name) for name in access.ACCOUNT_FILES}
            self.user.undo(self.saved)
        self.assertEqual(again, {name: self.read(name) for name in access.ACCOUNT_FILES})
        self.assertEqual(
            self.read("passwd"),
            "root:x:0:0::/root:/bin/bash\n# odd\nnobody:x:99:99::/:/bin/bash\nnobody2:x:98:98::/:/usr/sbin/nologin\n",
        )
        self.assertEqual(self.read("shadow"), "root:*:1:0:9:7:::\nnobody:$y$hash:1:0:9:7:::\n")
        self.assertEqual(self.read("group"), "sudo:x:27:alex,nobody\nempty:x:28:nobody\nother:x:29:nobody\nnew:x:30:\n")
        self.assertEqual(self.read("gshadow"), "sudo:*::alex,nobody\nempty:!::nobody\nother:!::nobody\n")
        self.assertEqual((self.folder / "shadow").stat().st_mode & 0o777, 0o640)
        self.user.release(self.saved)
        self.assertFalse((self.folder / "spares").exists())

    def test_undo_unlocks_nobody_who_was_locked_or_had_no_password(self):
        for saved in ({"was_locked": True}, {"had_password": False}):
            with self.subTest(saved):
                self.user.undo({**self.saved, **saved})
                self.assertIn("nobody:!$y$hash:1:0:9:7:::", self.read("shadow"))

    def test_waits_for_another_program_that_changes_users(self):
        with access.locked_accounts():
            child = subprocess.run(
                [sys.executable, "-c", "import fcntl,sys; fcntl.lockf(open(sys.argv[1], 'w'), fcntl.LOCK_EX | fcntl.LOCK_NB)", access.ACCOUNTS_LOCK],
                capture_output=True, check=False,
            )
        self.assertNotEqual(child.returncode, 0)


class Containers(unittest.TestCase):
    def plan(self, name="web", labels=None, port=8088, image="example/web:1", **settings):
        details = {
            "Name": f"/{name}", "Id": "abc", "State": {"Running": True},
            "Config": {"Labels": labels or {}, "Image": image},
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
            {"name": "dokploy-traefik", "image": "traefik:v3.8.3"},
            # Its tag belongs to a newer image by now, and Docker still says from which one it was started.
            {"name": "dokploy-traefik", "image": "traefik:v3.8.3@sha256:" + "1" * 64},
            {"name": "dokploy-traefik", "image": "docker.io/library/traefik"},
            {"name": "dokploy-traefik", "image": "nginx:1", "labels": {"com.docker.swarm.service.name": "web"}},
            {"name": "dokploy-other", "image": "nginx:1"},
            {"labels": {"com.docker.compose.project.working_dir": "/etc/dokploy/compose/web"}},
            {"AutoRemove": True},
        ):
            with self.subTest(case), self.assertRaises(access.Refusal):
                self.plan(**case)


    def test_stops_another_container_under_the_name_of_the_proxy(self):
        for image in ("nginx:1.29-alpine", "mallory/traefik:v3", "traefik-like:1", "sha256:" + "1" * 64):
            with self.subTest(image):
                changes, notes, saved = self.plan(name="dokploy-traefik", image=image)
                self.assertIn(f"image {image}", changes[0])
                self.assertIn("docker rename dokploy-traefik", notes[-1])
                target = access.Container({"name": "dokploy-traefik", "protocol": "tcp", "port": 8088})
                answer = subprocess.CompletedProcess([], 0, "", "")
                with mock.patch.object(access, "run", return_value=answer) as run, mock.patch.object(target, "release"):
                    target.change(saved)
                    target.undo(saved)
                self.assertEqual(
                    [call.args[0] for call in run.call_args_list],
                    [
                        ["docker", "update", "--restart=no", "abc"], ["docker", "stop", "abc"],
                        ["docker", "container", "inspect", "--", "abc"],
                        ["docker", "update", "--restart=on-failure:3", "abc"], ["docker", "start", "abc"],
                    ],
                )
        self.assertNotIn("rename", " ".join(self.plan()[1]))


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
            "KEPT_FOLDER": self.folder / "kept", "UNIT_FOLDER": self.folder, "PROBLEM": self.folder / "problem", "run": mock.Mock(),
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

    def list_left_over(self):
        return [path.name for path in self.folder.iterdir() if path.name.startswith(".")]

    def test_the_undo_of_a_key_needs_no_space(self):
        for added in ("", f"{DOKPLOY_KEY}\n"):
            with self.subTest(added):
                self.path.write_text(self.before)
                access.apply(self.request, 5)
                self.assertEqual(self.list_left_over(), [".authorized_keys.fleet-undo"])
                self.path.write_text(self.path.read_text() + added)
                with full_disk():
                    access.open_target(self.request).undo(access.read_state()["saved"])
                self.assertEqual(sorted(self.path.read_text().splitlines()), sorted((self.before + added).splitlines()))
                access.undo(True)
                self.assertEqual(self.list_left_over(), [])

    def test_a_link_in_place_of_the_spare_file_is_not_written_to(self):
        access.apply(self.request, 5)
        victim, spare = self.folder / "victim", self.folder / ".authorized_keys.fleet-undo"
        victim.write_text("important")
        for put in (spare.symlink_to, spare.hardlink_to):
            spare.unlink(missing_ok=True)
            put(victim)
            self.path.write_text(access.read_state()["saved"]["rest"])
            access.open_target(self.request).undo(access.read_state()["saved"])
            self.assertEqual((victim.read_text(), self.path.read_text()), ("important", self.before))

    def test_a_change_that_finds_a_full_disk_leaves_nothing_behind(self):
        real = access.create_file
        for name in (".authorized_keys.fleet-undo", ".authorized_keys.fleet-partial"):
            def create(one, folder, content, name=name):
                if one == name:
                    raise OSError(errno.ENOSPC, "No space left on device")
                real(one, folder, content)

            with self.subTest(name), mock.patch.object(access, "create_file", create):
                self.assert_refused("No space left", lambda: access.apply(self.request, 5))
                self.assertEqual(self.path.read_text(), self.before)
            if access.read_state():
                access.undo(True)
            self.assertEqual((self.path.read_text(), self.list_left_over()), (self.before, []))

    def test_never_gives_up_because_of_a_full_disk_and_says_why(self):
        access.apply({**self.request, "admin_user": "root", "user": ANOTHER_USER}, 5)
        late = (access.read_boot()[0], time.clock_gettime(time.CLOCK_BOOTTIME) + 300 + access.UNDO_TRY_SECONDS + 1)
        for error in (OSError(errno.ENOSPC, "No space left on device"), access.Refusal("docker failed: no space left on device")):
            with mock.patch.object(access.Key, "undo", side_effect=error), mock.patch.object(access, "read_boot", return_value=late):
                with self.assertRaises(SystemExit):
                    access.undo(False)
            status = access.describe_status()
            self.assertTrue(status["armed"])
            self.assertIn("space left", status["undo_problem"])
        self.assertTrue(access.undo(True)["undone"])
        self.assertIsNone(access.describe_status()["undo_problem"])
        self.assertEqual(self.path.read_text(), self.before)

    def test_what_other_programs_undo_gets_space_first(self):
        with mock.patch.object(access, "BALLAST", str(self.folder / "undo/ballast")):
            (self.folder / "undo").mkdir()
            target = access.Container({"name": "web", "protocol": "tcp", "port": 80})
            target.reserve({})
            self.assertEqual((self.folder / "undo/ballast").stat().st_size, access.BALLAST_BYTES)
            access.run.side_effect = lambda *_, **__: self.assertFalse((self.folder / "undo/ballast").exists()) or mock.Mock(returncode=0)
            target.undo({"id": "1", "policy": "no", "was_running": True})
            self.assertEqual(access.run.call_count, 3)

    def test_gives_up_in_the_end_but_never_for_the_admin_user(self):
        for user, gives_up in (("root", True), (ANOTHER_USER, False)):
            with self.subTest(user):
                access.apply({**self.request, "kind": "key", "user": user, "admin_user": ANOTHER_USER}, 5)
                late = time.clock_gettime(time.CLOCK_BOOTTIME) + 300 + access.UNDO_TRY_SECONDS + 1
                with mock.patch.object(access.Key, "undo", side_effect=OSError("broken")):
                    with mock.patch.object(access, "seconds_left", return_value=0), self.assertRaises(SystemExit):
                        access.undo(False)
                    with mock.patch.object(access, "seconds_left", return_value=0), \
                            mock.patch.object(access, "read_boot", return_value=(access.read_boot()[0], late)):
                        if gives_up:
                            self.assertEqual(access.undo(False), {"undone": True, "problem": "broken"})
                            self.assertEqual(access.describe_status()["last_problem"], "broken")
                        else:
                            with self.assertRaises(SystemExit):
                                access.undo(False)
                self.assertEqual(access.describe_status()["armed"], not gives_up)
                self.path.write_text(self.before)

    def test_never_gives_up_on_a_user(self):
        late = {"boot": "another", "wall_until": 0}
        for kind, gives_up in (("user", False), ("container", True)):
            state = {**late, "request": {"kind": kind, "name": "sam", "admin_user": "alex"}}
            self.assertEqual(access.may_give_up(state, access.Refusal("busy")), gives_up)

    def test_a_folder_that_is_gone_does_not_keep_the_undo_waiting(self):
        folder = self.folder / "ssh"
        folder.mkdir()
        (folder / "keys").write_text(self.before)
        access.apply({**self.request, "path": str(folder / "keys")}, 5)
        for file in folder.iterdir():
            file.unlink()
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
            self.assert_refused("so nothing was changed", lambda: access.apply(self.request, 5))
        self.assertEqual(self.path.read_text(), self.before)
        self.assertFalse(access.describe_status()["armed"])


if __name__ == "__main__":
    unittest.main()
