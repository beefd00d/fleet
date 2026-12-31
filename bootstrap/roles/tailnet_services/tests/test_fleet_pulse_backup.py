"""Tests for the backups of Pulse, on real files, with Docker and Pulse replaced. Docker itself is tested on a real machine."""

import contextlib
import datetime
import errno
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import unittest
from unittest import mock

sys.dont_write_bytecode = True
PROGRAM = pathlib.Path(__file__).parents[1] / "files" / "fleet-pulse-backup"
LOADER = importlib.machinery.SourceFileLoader("fleet_pulse_backup", str(PROGRAM))
IMAGE = "rcourtman/pulse:6.11.1@sha256:" + "a" * 64
STATE = {"admin_password": "first", "compose": "c1", "tokens": {"read": {"id": "t1", "token": "read-1"}, "agent": {"id": "t2", "token": "agent-1"}}}


class PowerCut(BaseException):
    """Ends the program at once: what it would do afterwards does not happen."""


class FakeMachine:
    """Docker, and a Pulse that works with its data as long as there is a settings file, and knows the token in it."""

    def __init__(self, pulse, folder):
        self.pulse, self.data, self.state, self.image = pulse, folder / "volume" / "_data", "running", IMAGE
        self.commands, self.while_stopped, self.on_command = [], [], None
        self.cannot_start = 0
        self.is_healthy = True
        self.has_power = True

    def run(self, *command, check=True, given=None):
        if not self.has_power:
            raise PowerCut
        name = os.path.basename(command[0]) + " " + (command[2] if command[1] == "container" else command[1])
        self.commands.append(name)
        if self.on_command:
            self.on_command(name)
        output, status = "", 0
        if name == "docker inspect":
            details = {"State": {"Status": self.state}, "Config": {"Image": self.image},
                       "Mounts": [{"Type": "volume", "Destination": "/data", "Source": str(self.data)}]}
            return mock.Mock(returncode=int(not self.state), stdout=json.dumps([details]), stderr="Error: No such container: fleet-pulse")
        if name == "docker stop":
            self.state = "exited"
        elif name == "docker start":
            if self.cannot_start:
                self.cannot_start -= 1
                if check:
                    raise self.pulse.Problem("docker start failed: no space left on device")
                status = 1
            else:
                self.state = "running"
        elif name == "fleet-pulse access":
            assert json.loads(given)["is_locked"] is True
            saved = json.loads(pathlib.Path(self.pulse.STATE_FILE).read_text())
            if saved["admin_password"] != self.settings()["password"]:
                status, output = 1, json.dumps({"problem": "Pulse does not accept the password"})
            else:
                pathlib.Path(self.pulse.AGENT_TOKEN_FILE).write_text(saved["tokens"]["agent"]["token"] + "\n")
        return mock.Mock(returncode=status, stdout=output, stderr="")

    def settings(self):
        return json.loads((self.data / "system.json").read_text())

    def ask(self, path, headers=None):
        if self.state != "running" or not self.is_healthy or not (self.data / "system.json").exists():
            return 0
        if path == "/api/health":
            return 200 if self.settings().get("works", True) else 0
        return 200 if headers["X-API-Token"] == self.settings()["token"] else 401


class PulseBackupTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.pulse = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_pulse_backup", LOADER))
        LOADER.exec_module(self.pulse)
        for name in ("backups", "private", "status", "request", "volume", "agent"):
            (self.folder / name).mkdir()
        backups = self.folder / "backups"
        self.backups = backups
        for name, path in {
            "BACKUP_FOLDER": backups, "STAGING_FOLDER": backups / ".unfinished", "JOURNAL_FILE": backups / ".journal.json",
            "LOCK_FILE": self.folder / "lock", "STATE_FILE": self.folder / "private/pulse.json",
            "AGENT_TOKEN_FILE": self.folder / "private/agent-token", "AGENT_COPY_FILE": self.folder / "agent/token",
            "HANDOVER_FILE": self.folder / "status/pulse.json", "REQUEST_FILE": self.folder / "request/pulse-backup",
            "REPORT_FILE": self.folder / "status/pulse-backups.json",
        }.items():
            setattr(self.pulse, name, str(path))
        # The tests do not run as root, so the owner of a file can only be the user itself.
        write_file = self.pulse.write_file
        self.pulse.write_file = lambda path, content, mode, owner=None: write_file(path, content, mode, (os.getuid(), os.getgid()))
        self.pulse.READY_SECONDS = self.pulse.START_SECONDS = 0
        self.pulse.KEPT_FREE_BYTES = self.pulse.KEPT_FREE_BY_RESTORE_BYTES = 0
        self.machine = FakeMachine(self.pulse, self.folder)
        self.pulse.run, self.pulse.ask = self.machine.run, self.machine.ask
        self.write("private/pulse.json", json.dumps(STATE))
        self.write("private/agent-token", "agent-1\n")
        self.write("agent/token", "agent-1\n")
        self.write("status/pulse.json", json.dumps({"address": "http://192.0.2.1:7655", "agentAddress": "https://pulse.example.ts.net"}))
        self.data = self.machine.data
        (self.data / "audit").mkdir(parents=True)
        (self.data / "empty").mkdir()
        self.write_settings(password="first", token="read-1", note="old")
        (self.data / ".encryption.key").write_text("the key")
        (self.data / ".encryption.key").chmod(0o600)
        self.write_rows("metrics.db", 3)
        self.output = io.StringIO()
        redirect = contextlib.redirect_stdout(self.output)
        redirect.__enter__()
        self.addCleanup(redirect.__exit__, None, None, None)

    def write(self, name, text):
        (self.folder / name).write_text(text)

    def write_settings(self, **settings):
        (self.data / "system.json").write_text(json.dumps(settings))

    def write_rows(self, name, count):
        with contextlib.closing(sqlite3.connect(self.data / name)) as database:
            database.execute("create table if not exists sample (value)")
            database.executemany("insert into sample values (?)", [(number,) for number in range(count)])
            database.commit()

    def report(self):
        return json.loads((self.folder / "status/pulse-backups.json").read_text())

    def names(self):
        return sorted(path.name for path in self.backups.iterdir())

    def back_up(self, reason="manual"):
        self.pulse.run_backup(reason)
        return self.pulse.list_backups()[0]["name"]

    def snapshot(self):
        return {str(path.relative_to(self.data)): (path.stat().st_mode, path.read_bytes() if path.is_file() else None)
                for path in self.data.rglob("*")}

    def change_after_backup(self):
        self.write_settings(password="second", token="read-2", note="new")
        (self.data / "added.json").write_text("{}")
        (self.data / "metrics.db").unlink()
        self.write("private/pulse.json", json.dumps({**STATE, "admin_password": "second", "compose": "c2", "tokens": {
            "read": {"id": "t8", "token": "read-2"}, "agent": {"id": "t9", "token": "agent-2"}}}))

    def rewrite(self, name, change):
        """Writes an archive again with other members. change gets and returns a list of (details, content)."""
        path = self.backups / name
        with tarfile.open(path) as archive:
            members = [(member, archive.extractfile(member).read() if member.isreg() else b"") for member in archive]
        with tarfile.open(path, "w:gz") as archive:
            for details, content in change(members):
                details.size = len(content)
                archive.addfile(details, io.BytesIO(content))
        return name


class BackupTest(PulseBackupTest):
    def test_copies_while_pulse_is_stopped_and_packs_while_it_runs(self):
        states = []
        copy, pack = self.pulse.copy_data, self.pulse.write_archive
        self.pulse.copy_data = lambda *given: (states.append(self.machine.state), copy(*given))
        self.pulse.write_archive = lambda *given: (states.append(self.machine.state), pack(*given))[1]
        name = self.back_up("scheduled")
        self.assertEqual(states, ["exited", "running"])
        self.assertRegex(name, r"^pulse-scheduled-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.tar\.gz$")
        self.assertEqual(self.names(), [name])
        self.assertEqual((self.backups / name).stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.report()["last"]["result"], "succeeded")
        self.assertEqual([backup["name"] for backup in self.report()["backups"]], [name])
        self.assertNotIn("read-1", (self.folder / "status/pulse-backups.json").read_text() + self.output.getvalue())

    def test_what_is_in_the_wal_is_in_the_backup(self):
        writer = sqlite3.connect(self.data / "metrics.db")
        self.addCleanup(writer.close)
        writer.execute("pragma journal_mode = wal")
        writer.execute("insert into sample values ('only in the wal')")
        writer.commit()
        name = self.back_up()
        with tempfile.TemporaryDirectory() as folder:
            with tarfile.open(self.backups / name) as archive:
                (pathlib.Path(folder) / "one.db").write_bytes(archive.extractfile("data/metrics.db").read())
                self.assertNotIn("data/metrics.db-wal", archive.getnames())
            with contextlib.closing(sqlite3.connect(f"{folder}/one.db")) as database:
                self.assertEqual(database.execute("select count(*) from sample where value = 'only in the wal'").fetchone(), (1,))

    def test_does_not_touch_a_pulse_that_is_stopped_missing_or_failing(self):
        for state, reason in (("exited", "is stopped"), ("restarting", "does not work"), ("", "no Pulse")):
            self.machine.state, self.machine.commands = state, []
            with self.assertRaisesRegex(self.pulse.Problem, reason):
                self.pulse.run_backup("scheduled")
            self.assertEqual(self.machine.commands, ["docker inspect"])
            self.assertEqual(self.report()["last"]["result"], "skipped")
        self.machine.state, self.machine.is_healthy = "running", False
        with self.assertRaisesRegex(self.pulse.Problem, "does not work"):
            self.pulse.run_backup("scheduled")
        self.assertNotIn("docker stop", self.machine.commands)

    def test_is_skipped_before_pulse_is_stopped_when_there_is_no_room(self):
        self.pulse.KEPT_FREE_BYTES = 10 ** 18
        with self.assertRaisesRegex(self.pulse.Problem, "too full"):
            self.pulse.run_backup("scheduled")
        self.assertNotIn("docker stop", self.machine.commands)
        self.assertEqual(self.names(), [])

    def test_is_skipped_when_the_data_is_too_large(self):
        with open(self.data / "large", "wb") as file:
            file.truncate(self.pulse.LARGEST_DATA_BYTES + 1)
        with self.assertRaisesRegex(self.pulse.Problem, "a backup may have 2000 MB"):
            self.pulse.run_backup("scheduled")
        self.assertNotIn("docker stop", self.machine.commands)

    def test_starts_pulse_when_the_disk_becomes_full(self):
        for function in ("copy_data", "write_archive"):
            with mock.patch.object(self.pulse, function, side_effect=OSError(errno.ENOSPC, "No space")):
                with self.assertRaisesRegex(self.pulse.Problem, "disk of this machine is full"):
                    self.pulse.run_backup("scheduled")
            self.assertEqual(self.machine.state, "running")
            self.assertEqual(self.names(), [])
            self.assertEqual(self.report()["last"]["result"], "failed")

    def test_starts_pulse_when_it_is_stopped_by_hand(self):
        with mock.patch.object(self.pulse, "copy_data", side_effect=KeyboardInterrupt("It was stopped")):
            with self.assertRaises(KeyboardInterrupt):
                self.pulse.run_backup("manual")
        self.assertEqual((self.machine.state, self.names()), ("running", []))

    def test_uses_the_space_kept_for_docker_and_then_tries_again(self):
        self.machine.cannot_start = 1
        self.back_up()
        self.assertIn("fleet make-room", self.machine.commands)
        self.machine.cannot_start = 2
        with self.assertRaisesRegex(self.pulse.Problem, "could not be started again"):
            self.pulse.run_backup("manual")
        self.assertTrue(self.pulse.must_try_again())
        self.pulse.handle_request()
        self.assertEqual(self.machine.state, "running")
        self.assertFalse(self.pulse.must_try_again())

    def test_gives_up_after_some_attempts_when_the_disk_is_not_the_reason(self):
        self.pulse.write_json(self.pulse.JOURNAL_FILE, {"action": "backup"})
        self.machine.cannot_start = 100
        for expected in (True, True, False):
            with self.assertRaises(self.pulse.NotInOrder):
                self.pulse.recover()
            self.assertEqual(self.pulse.must_try_again(), expected)

    def test_refuses_a_damaged_database_and_keeps_old_backups(self):
        old = "pulse-scheduled-2020-01-01T00-00-00.000Z.tar.gz"
        self.write(f"backups/{old}", "")
        self.write_rows("metrics.db", 5000)
        with open(self.data / "metrics.db", "r+b") as file:
            file.seek(8192)
            file.write(b"\xff" * 8192)
        with self.assertRaisesRegex(self.pulse.Problem, "metrics.db of Pulse is damaged"):
            self.pulse.run_backup("scheduled")
        self.assertEqual(self.names(), [old])

    def test_never_follows_a_link_out_of_the_data(self):
        secret = self.folder / "secret"
        secret.write_text("of the machine")
        (self.data / "link").symlink_to(secret)
        (self.data / "folder-link").symlink_to(self.folder / "private")
        os.mkfifo(self.data / "pipe")
        name = self.back_up()
        with tarfile.open(self.backups / name) as archive:
            self.assertFalse([member.name for member in archive if "link" in member.name or "pipe" in member.name])
        self.assertIn("Left out link", self.output.getvalue())

    def test_removes_old_ones_only_after_a_new_one_on_schedule(self):
        old, foreign = "pulse-manual-2020-01-01T00-00-00.000Z.tar.gz", "my-copy.tar.gz"
        for name in (old, foreign):
            self.write(f"backups/{name}", "")
        self.back_up("manual")
        self.assertIn(old, self.names())
        self.back_up("scheduled")
        self.assertNotIn(old, self.names())
        self.assertIn(foreign, self.names())


class RestoreTest(PulseBackupTest):
    def test_brings_back_the_data_the_password_and_the_tokens(self):
        before = self.snapshot()
        name = self.back_up()
        self.change_after_backup()
        self.pulse.run_restore(name)
        self.assertEqual(self.snapshot(), before)
        saved = json.loads((self.folder / "private/pulse.json").read_text())
        self.assertEqual((saved["admin_password"], saved["tokens"]["read"]["token"], saved["compose"]), ("first", "read-1", "c2"))
        self.assertEqual((self.folder / "agent/token").read_text(), "agent-1\n")
        self.assertEqual(sorted(os.listdir(self.folder / "volume")), ["_data"])
        self.assertEqual(self.machine.state, "running")
        self.assertEqual(self.report()["last"]["result"], "succeeded")
        # And back again, from what was saved before the restore.
        self.pulse.run_restore(next(backup["name"] for backup in self.pulse.list_backups() if backup["reason"] == "before-restore"))
        self.assertEqual(self.machine.settings()["note"], "new")

    def test_works_when_pulse_is_stopped_or_its_data_is_damaged(self):
        name = self.back_up()
        self.write_rows("metrics.db", 5000)
        (self.data / "metrics.db").write_bytes(b"SQLite format 3\0 damaged")
        self.machine.state = "exited"
        self.pulse.run_restore(str(self.backups / name))
        self.assertEqual((self.machine.state, self.machine.settings()["note"]), ("running", "old"))

    def refuse(self, name, reason):
        before = self.snapshot()
        self.machine.commands = []
        with self.assertRaisesRegex(self.pulse.Problem, reason):
            self.pulse.run_restore(name)
        self.assertEqual(self.snapshot(), before)
        self.assertNotIn("docker stop", self.machine.commands)
        self.assertEqual(sorted(os.listdir(self.folder / "volume")), ["_data"])
        self.assertFalse(os.path.exists(self.pulse.JOURNAL_FILE))

    def test_refuses_a_truncated_or_changed_file_before_anything_is_replaced(self):
        (self.data / "random").write_bytes(os.urandom(200_000))
        name = self.back_up()
        content = (self.backups / name).read_bytes()
        for damaged in (content[:len(content) // 2], content[:-3000], content[:100_000] + b"x" + content[100_001:], b"", b"no archive"):
            (self.backups / name).write_bytes(damaged)
            self.refuse(name, "damaged, or no backup of Pulse")
        self.refuse("pulse-manual-2020-01-01T00-00-00.000Z.tar.gz", "cannot be read")
        self.refuse("fleet.sqlite", "ends in .tar.gz")

    def test_refuses_an_archive_that_is_not_as_its_list_says(self):
        original = (self.backups / self.back_up()).read_bytes()
        name = self.names()[0]

        def change_settings(members):
            return [(details, b"{}" if details.name == "data/system.json" else content) for details, content in members]

        def change_same_size(members):
            return [(details, content.replace(b"old", b"bad") if details.name == "data/system.json" else content) for details, content in members]

        def add_file(members):
            return [*members, (tarfile.TarInfo("data/more"), b"1")]

        def leave_out_file(members):
            return [member for member in members if member[0].name != "data/.encryption.key"]

        def make_link(members):
            for details, _ in members:
                if details.name == "data/system.json":
                    details.type, details.linkname = tarfile.SYMTYPE, "/etc/shadow"
            return [(details, b"" if details.issym() else content) for details, content in members]

        def without_list(members):
            return members[1:]

        for change in (change_settings, change_same_size, add_file, leave_out_file, make_link, without_list):
            with self.subTest(change.__name__):
                (self.backups / name).write_bytes(original)
                self.refuse(self.rewrite(name, change), "damaged, or no backup of Pulse")

    def test_never_writes_outside_its_folder(self):
        original = (self.backups / self.back_up()).read_bytes()
        name = self.names()[0]
        for path in ("../escaped", "/tmp/escaped", "audit/../../escaped", "", "a//b"):
            def change(members, path=path):
                manifest = json.loads(members[0][1])
                next(entry for entry in manifest["entries"] if entry["path"] == "system.json")["path"] = path
                for details, _ in members:
                    if details.name == "data/system.json":
                        details.name = "data/" + path
                return [(members[0][0], json.dumps(manifest).encode()), *members[1:]]

            with self.subTest(path):
                (self.backups / name).write_bytes(original)
                self.refuse(self.rewrite(name, change), "a path is not safe")

    def test_refuses_a_backup_from_a_newer_pulse(self):
        self.machine.image = IMAGE.replace("6.11.1", "6.12.0")
        name = self.back_up()
        self.machine.image = IMAGE
        self.refuse(name, "from a newer Pulse")

    def test_refuses_without_an_installed_pulse(self):
        name = self.back_up()
        (self.folder / "status/pulse.json").unlink()
        self.refuse(name, "not installed on this machine")

    def test_refuses_without_room(self):
        name = self.back_up()
        self.pulse.KEPT_FREE_BY_RESTORE_BYTES = 10 ** 18
        self.refuse(name, "too full")

    def test_undoes_a_restore_that_does_not_work(self):
        self.write_settings(password="first", token="read-1", works=False)
        broken = self.make_archive()
        self.write_settings(password="first", token="another", note="wrong token")
        wrong_token = self.make_archive()
        self.change_after_backup()
        before, state = self.snapshot(), (self.folder / "private/pulse.json").read_text()
        for name, reason in ((broken, "does not work with this backup"), (wrong_token, "does not accept Fleet's token")):
            with self.assertRaisesRegex(self.pulse.Problem, reason + ".*undone"):
                self.pulse.run_restore(name)
            self.assertEqual(self.snapshot(), before)
            self.assertEqual(json.loads((self.folder / "private/pulse.json").read_text()), json.loads(state))
            self.assertEqual(self.machine.state, "running")
            self.assertFalse(os.path.exists(self.pulse.JOURNAL_FILE))

    def make_archive(self):
        return self.pulse.write_archive(str(self.data), "manual", IMAGE, STATE)

    def test_undoes_a_restore_on_a_disk_that_becomes_full(self):
        name = self.back_up()
        self.change_after_backup()
        before = self.snapshot()
        with mock.patch.object(self.pulse, "write_archive", side_effect=OSError(errno.ENOSPC, "No space")):
            with self.assertRaisesRegex(self.pulse.Problem, "is full. The restore was undone"):
                self.pulse.run_restore(name)
        self.assertEqual((self.snapshot(), self.machine.state), (before, "running"))

    def test_a_power_cut_at_any_point_leaves_the_old_data_or_the_restored_data(self):
        name = self.back_up()
        old = self.snapshot()
        self.change_after_backup()
        new = self.snapshot()
        shutil.copytree(self.folder, self.folder.with_name(self.folder.name + "-kept"), dirs_exist_ok=True)
        kept = self.folder.with_name(self.folder.name + "-kept")
        self.addCleanup(shutil.rmtree, kept)
        outcomes = []
        for step in range(1, 60):
            shutil.rmtree(self.folder)
            shutil.copytree(kept, self.folder)
            self.machine.state = "running"
            has_ended = self.cut_power_at(step, lambda: self.pulse.run_restore(name))
            # Docker does not start what was stopped, and starts what ran.
            self.pulse.handle_request()
            self.assertFalse(os.path.exists(self.pulse.JOURNAL_FILE), step)
            self.assertEqual(sorted(os.listdir(self.folder / "volume")), ["_data"], step)
            self.assertEqual(self.machine.state, "running", step)
            is_old = self.snapshot() == old
            self.assertTrue(is_old or self.snapshot() == new, step)
            password = json.loads((self.folder / "private/pulse.json").read_text())["admin_password"]
            self.assertEqual(password, "first" if is_old else "second", step)
            self.assertNotIn(".unfinished", self.names())
            outcomes.append(is_old)
            if has_ended:
                break
        else:
            self.fail("The restore never came to its end")
        self.assertGreater(len(outcomes), 10)
        self.assertEqual(outcomes, sorted(outcomes))

    def test_a_power_cut_during_a_backup(self):
        before = self.snapshot()
        for step in range(1, 60):
            has_ended = self.cut_power_at(step, lambda: self.pulse.run_backup("manual"))
            self.pulse.handle_request()
            self.assertEqual((self.machine.state, self.snapshot()), ("running", before), step)
            self.assertFalse(os.path.exists(self.pulse.STAGING_FOLDER))
            self.assertFalse(os.path.exists(self.pulse.JOURNAL_FILE))
            if has_ended:
                break
        else:
            self.fail("The backup never came to its end")
        for backup in self.pulse.list_backups():
            self.pulse.run_restore(backup["name"])

    def cut_power_at(self, step, work):
        """Ends the program at the given change of a file or of Docker. True when it had ended before."""
        count = 0

        def counting(function):
            def counted(*given, **named):
                nonlocal count
                count += 1
                if count >= step:
                    self.machine.has_power = False
                    raise PowerCut
                return function(*given, **named)
            return counted

        def change_nothing_after(function):
            return counting(function)

        with contextlib.ExitStack() as patches:
            for module, name in ((os, "rename"), (os, "replace"), (os, "unlink"), (shutil, "rmtree"), (os, "mkdir")):
                patches.enter_context(mock.patch.object(module, name, change_nothing_after(getattr(module, name))))
            patches.enter_context(mock.patch.object(self.pulse, "run", counting(self.machine.run)))
            try:
                work()
            except PowerCut:
                return False
            finally:
                self.machine.has_power = True
        return True


class RequestTest(PulseBackupTest):
    def ask_for(self, content):
        self.write("request/pulse-backup", content)
        self.pulse.handle_request()
        self.assertEqual(os.listdir(self.folder / "request"), [])

    def test_does_what_the_app_asked_for(self):
        self.ask_for("scheduled")
        self.assertEqual([backup["reason"] for backup in self.pulse.list_backups()], ["scheduled"])

    def test_ignores_everything_else(self):
        for content in ("", "restore pulse-1", "manual\n../../etc", "x" * 10_000):
            self.ask_for(content)
        (self.folder / "request/pulse-backup").symlink_to(self.folder / "private/pulse.json")
        self.pulse.handle_request()
        os.mkfifo(self.folder / "request/pulse-backup")
        self.pulse.handle_request()
        self.assertEqual(os.listdir(self.folder / "request"), [])
        self.assertTrue((self.folder / "private/pulse.json").exists())
        self.assertNotIn("docker stop", self.machine.commands)
        self.assertNotIn("etc", self.output.getvalue())

    def test_the_app_cannot_keep_pulse_stopped(self):
        self.ask_for("manual")
        self.ask_for("scheduled")
        self.assertEqual(self.machine.commands.count("docker stop"), 1)
        report = self.report()
        report["last"]["at"] = self.pulse.as_text(self.pulse.now() - datetime.timedelta(minutes=11))
        self.write("status/pulse-backups.json", json.dumps(report))
        for number in range(6):
            moment = self.pulse.as_text(self.pulse.now() - datetime.timedelta(hours=2, seconds=number)).replace(":", "-")
            self.write(f"backups/pulse-manual-{moment}.tar.gz", "")
        self.ask_for("manual")
        self.assertEqual(self.machine.commands.count("docker stop"), 1)
        self.ask_for("scheduled")
        self.assertEqual(self.machine.commands.count("docker stop"), 2)

    def test_the_list_is_the_same_the_second_time(self):
        self.assertTrue(self.pulse.save_report())
        self.assertFalse(self.pulse.save_report())


class StatusTest(PulseBackupTest):
    def test_names_the_newest_and_what_is_wrong(self):
        self.assertEqual(self.pulse.describe_status(), {"lines": ["Pulse backup: none yet"], "problems": []})
        name = self.back_up()
        self.assertEqual(self.pulse.describe_status(), {"lines": [f"Pulse backup: {name}"], "problems": []})
        self.machine.state = "exited"
        with self.assertRaises(self.pulse.Problem):
            self.pulse.run_backup("scheduled")
        self.assertEqual(self.pulse.describe_status()["problems"], ["No backup of Pulse was made. Pulse is stopped."])

    def test_says_when_none_was_made_for_long(self):
        self.write("backups/pulse-scheduled-2020-01-01T00-00-00.000Z.tar.gz", "")
        self.assertIn("more than 8 days old", self.pulse.describe_status()["problems"][0])

    def test_names_the_repair(self):
        self.pulse.write_json(self.pulse.JOURNAL_FILE, {"action": "backup"})
        self.assertIn("sudo systemctl restart fleet-pulse-backup", self.pulse.describe_status()["problems"][0])


if __name__ == "__main__":
    unittest.main()
