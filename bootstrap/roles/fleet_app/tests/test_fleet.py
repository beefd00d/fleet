"""Tests for the decisions of the fleet command. Run: python3 -m unittest discover bootstrap/roles/fleet_app/tests

What it does to containers is tested on a real machine: see docs/testing.md.
"""

import contextlib
import datetime
import errno
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import signal
import sqlite3
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.dont_write_bytecode = True
PROGRAM = pathlib.Path(__file__).parent.parent / "files" / "fleet"
loader = importlib.machinery.SourceFileLoader("fleet", str(PROGRAM))
fleet = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet", loader))
loader.exec_module(fleet)
ORIGINAL_DOWNLOAD = fleet.download

# Some tests replace it.
REAL_RUN = fleet.run
IMAGE_NAME = "ghcr.io/example/fleet"
OLD_WEB = "0123456789ab"
OLD_WORKER = "ba9876543210"


def make_database(path, tables=("__drizzle_migrations", "machine")):
    with contextlib.closing(sqlite3.connect(path)) as database:
        for table in tables:
            database.execute(f"create table {table} (id text)")


def disk_full():
    return OSError(errno.ENOSPC, "No space left on device")


class FakeDocker:
    """Containers as Docker and Compose leave them: a name and a state for each, in the order in which they were made."""

    def __init__(self, containers, unlisted=(), cannot_start=(), cannot_remove=()):
        self.containers = dict(containers)
        self.unlisted, self.cannot_start, self.cannot_remove = set(unlisted), set(cannot_start), set(cannot_remove)
        self.foreign = set()
        self.commands = []

    def describe(self, name):
        return {
            "Id": f"id-of-{name}", "Name": f"/{name}", "RestartCount": 0, "State": {"Status": self.containers[name]},
            "Config": {"Labels": {} if name in self.foreign else {
                "com.docker.compose.project": "fleet", "com.docker.compose.service": name.split("fleet-")[1].split("-")[0],
            }},
        }

    def docker(self, *arguments, check=True):
        self.commands.append(arguments)
        output, status = "", 0
        if arguments[0] == "ps":
            assert "label=com.docker.compose.oneoff=False" in arguments, arguments
            output = "\n".join(f"id-of-{name}" for name in self.containers if name not in self.unlisted | self.foreign)
        elif arguments[:2] == ("container", "inspect"):
            wanted = [name.removeprefix("id-of-") for name in arguments[2:]]
            output = json.dumps([self.describe(name) for name in wanted if name in self.containers])
            status = int(any(name not in self.containers for name in wanted))
        elif arguments[0] == "rm":
            name = arguments[-1].removeprefix("id-of-")
            if name in self.cannot_remove:
                status = 1
            else:
                del self.containers[name]
        elif arguments[0] == "compose" and "up" in arguments:
            status, output = self.up()
        elif arguments[0] == "compose" and "stop" in arguments:
            self.containers.update({name: "exited" for name, state in self.containers.items() if state in fleet.STARTED_STATES})
        if status and check:
            raise fleet.FleetError(output or "docker failed")
        return mock.Mock(returncode=status, stdout=output, stderr=output)

    def up(self):
        """As seen on Debian 13 with Compose 5: of two containers it removes the newer, and starts neither."""
        said = []
        for service in fleet.SERVICES:
            name = f"fleet-{service}-1"
            replacements = [other for other in self.containers if other.endswith(f"_{name}")]
            if self.containers.get(name) == "dead":
                return 1, "container is marked for removal and cannot be started"
            if name in self.containers and replacements:
                for other in replacements:
                    del self.containers[other]
                said.append(f"Container {replacements[0]} Removed")
            elif self.containers.get(name) != "running" and name not in self.cannot_start:
                for other in replacements:
                    del self.containers[other]
                self.containers[name] = "running"
                said.append(f"Container {name} Started")
        return 0, "\n".join(said)


BOTH_RUN = {"fleet-web-1": "running", "fleet-worker-1": "running"}
# What the tester saw after a kill or a power failure while Compose replaced the containers, and more of the same kind.
CUT_OFF_STATES = {
    "the old web is gone, the new worker has its name": {f"{OLD_WEB}_fleet-web-1": "created", "fleet-worker-1": "created"},
    "the old web is there": {"fleet-web-1": "exited", f"{OLD_WEB}_fleet-web-1": "created", f"{OLD_WORKER}_fleet-worker-1": "created"},
    "the old worker is there": {"fleet-web-1": "created", "fleet-worker-1": "exited", f"{OLD_WORKER}_fleet-worker-1": "created"},
    "both old ones are there": {
        "fleet-web-1": "exited", "fleet-worker-1": "exited", f"{OLD_WEB}_fleet-web-1": "created", f"{OLD_WORKER}_fleet-worker-1": "created",
    },
    "the old worker is dead": {f"{OLD_WORKER}_fleet-worker-1": "created", "fleet-worker-1": "dead", "fleet-web-1": "exited"},
    "only a dead one": {"fleet-worker-1": "dead", "fleet-web-1": "exited"},
    "a dead replacement": {**BOTH_RUN, f"{OLD_WEB}_fleet-web-1": "dead"},
    "a replacement that runs": {f"{OLD_WEB}_fleet-web-1": "running", "fleet-worker-1": "running"},
    "one was stopped": {"fleet-web-1": "running", "fleet-worker-1": "exited"},
    "one is paused": {"fleet-web-1": "paused", "fleet-worker-1": "running"},
    "one is missing": {"fleet-web-1": "running"},
    "none": {},
}


def days_from_now(days):
    return fleet.as_text(fleet.now() + datetime.timedelta(days=days))


class Requests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.path = self.folder / "version"
        self.output = io.StringIO()

    def take(self):
        with contextlib.redirect_stdout(self.output):
            version = fleet.take_request(str(self.path))
        self.assertFalse(os.path.lexists(self.path), "a request that stays starts the service again for ever")
        return version

    def test_accepts_a_version(self):
        for text in ("1.2.3", "0.10.0\n", "999999.0.0"):
            self.path.write_text(text)
            self.assertEqual(self.take(), text.strip())

    def test_ignores_everything_else(self):
        for content in (
            b"", b"\n", b"1.2", b"1.2.3.4", b"v1.2.3", b"01.2.3", b"1.2.3-beta", b" 1.2.3", b"1.2.3\n\n", b"1.2.3\r\n",
            b"1.2.3; reboot", b"$(reboot)", b"`id`", b"../../etc/passwd", b"/etc/passwd", b"1.2.3\0", b"1.2.3\n4.5.6",
            b"--help", "١.٢.٣".encode(), b"\xff\xfe", b"9" * 1_000_000, b"1.2." + b"3" * 40, b"1234567.0.0",
        ):
            self.path.write_bytes(content)
            self.assertIsNone(self.take(), content[:40])
        self.assertNotIn("reboot", self.output.getvalue())

    def test_does_not_follow_a_link(self):
        target = self.folder / "target"
        target.write_text("1.2.3")
        self.path.symlink_to(target)
        self.assertIsNone(self.take())
        self.assertEqual(target.read_text(), "1.2.3")

    def test_does_not_wait_for_a_pipe(self):
        os.mkfifo(self.path)
        self.assertIsNone(self.take())

    def test_removes_a_folder_without_following_links_in_it(self):
        outside = self.folder / "outside"
        outside.mkdir()
        (outside / "kept").write_text("")
        self.path.mkdir()
        (self.path / "link").symlink_to(outside)
        self.assertIsNone(self.take())
        self.assertTrue((outside / "kept").exists())

    def test_removes_folders_that_are_too_deep_for_python(self):
        self.path.mkdir()
        descriptor = os.open(self.path, os.O_RDONLY)
        for _ in range(3000):
            os.mkdir("deeper", dir_fd=descriptor)
            deeper = os.open("deeper", os.O_RDONLY, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = deeper
        os.close(descriptor)
        self.assertIsNone(self.take())

    def test_no_request(self):
        self.assertIsNone(self.take())
        self.assertEqual(self.output.getvalue(), "")


class Actions(unittest.TestCase):
    def state(self, until=1):
        return {
            "current": {"version": "0.10.0"},
            "previous": {"version": "0.9.0", "until": days_from_now(until)},
            "switching": None,
        }

    def test_newer(self):
        self.assertEqual(fleet.choose_action("0.11.0", self.state()), "update")

    def test_going_back_only_to_the_version_from_before(self):
        self.assertEqual(fleet.choose_action("0.9.0", self.state()), "go_back")
        for version, state in (
            ("0.8.0", self.state()),
            ("0.9.1", self.state()),
            ("0.10.0", self.state()),
            ("0.9.0", self.state(until=-1)),
            ("0.9.0", {**self.state(), "previous": None}),
        ):
            with self.assertRaises(fleet.FleetError):
                fleet.choose_action(version, state)


class Releases(unittest.TestCase):
    def release(self, **changes):
        digest = "sha256:" + "a" * 64
        return json.dumps({
            "format": 1, "version": "1.2.3", "compose": "services: {}", "changesMachineSetup": False,
            "images": {"web": f"{IMAGE_NAME}@{digest}", "worker": f"{IMAGE_NAME}@{digest}"}, **changes,
        })

    def check(self, content):
        return fleet.check_release(content, "1.2.3", IMAGE_NAME)

    def test_accepts_a_complete_release(self):
        self.assertEqual(self.check(self.release())["version"], "1.2.3")

    def test_refuses_anything_else(self):
        digest = "a" * 64
        images = {"web": f"{IMAGE_NAME}@sha256:{digest}"}
        for content in (
            "", "[]", "null", "{}",
            self.release(version="1.2.4"),
            self.release(format=2),
            self.release(compose=None),
            self.release(changesMachineSetup="no"),
            self.release(images=images),
            self.release(images={**images, "worker": f"{IMAGE_NAME}:worker-1.2.3"}),
            self.release(images={**images, "worker": f"ghcr.io/other/fleet@sha256:{digest}"}),
            self.release(images={**images, "worker": f"{IMAGE_NAME}@sha256:{digest}\n"}),
            self.release(images=[]),
        ):
            with self.assertRaises(fleet.FleetError, msg=content):
                self.check(content)

    def test_the_signer_is_the_workflow_of_this_repository_at_this_tag(self):
        arguments = fleet.signer_arguments({"repository": "example/fleet", "publicKeyFile": None}, "1.2.3")
        self.assertIn(
            "https://github.com/example/fleet/.github/workflows/release.yml@refs/tags/v1.2.3", arguments,
        )
        self.assertNotIn("--rekor-threshold=0", arguments)


    def fetch(self, download, settings):
        with tempfile.TemporaryDirectory() as folder, mock.patch.multiple(
            fleet, RELEASES_FOLDER=folder, REPORT_FILE=f"{folder}/report", download=download,
            run_cosign=lambda *_: None, docker=lambda *_: None, save_release=lambda _: None,
        ), mock.patch.object(fleet.os, "sync", lambda: None), contextlib.redirect_stdout(io.StringIO()) as output:
            settings = {"releasesAddress": "http://192.0.2.1", "publicKeyFile": None, "imageName": IMAGE_NAME, **settings}
            fleet.fetch_release(settings, "1.2.3", fleet.Report("update", "1.2.3", "1.2.2"))
        return output.getvalue()

    def test_says_that_a_release_has_no_signature(self):
        def refuse(address, **_):
            error = fleet.urllib.error.HTTPError(address, 404, "Not Found", {}, None)
            self.addCleanup(error.close)
            raise error

        def download(address):
            if address.endswith(fleet.RELEASE_FILE):
                return self.release().encode()
            with mock.patch.object(fleet.urllib.request, "urlopen", refuse):
                return ORIGINAL_DOWNLOAD(address)

        with self.assertRaises(fleet.FleetError) as caught:
            self.fetch(download, {"repository": "example/fleet"})
        self.assertEqual(
            str(caught.exception),
            "Release 1.2.3 has no signature, so nothing was installed. Details: "
            "http://192.0.2.1/v1.2.3/fleet-release.json.sigstore.json answers with HTTP 404",
        )

    def test_says_once_whose_signature_was_accepted(self):
        for settings, signer in (
            ({"repository": "example/fleet"}, "https://github.com/example/fleet/.github/workflows/release.yml@refs/tags/v1.2.3"),
            ({"publicKeyFile": "/etc/fleet/key.pub"}, "/etc/fleet/key.pub"),
        ):
            lines = self.fetch(lambda _: self.release().encode(), settings).splitlines()
            accepted = [line for line in lines if "signature" in line]
            self.assertEqual(accepted, [f"The signature of release 1.2.3 was accepted. Signed by {signer}"])

    def test_images_are_on_disk_before_the_release_counts_as_downloaded(self):
        steps = []
        with tempfile.TemporaryDirectory() as folder, mock.patch.multiple(
            fleet, RELEASES_FOLDER=folder, REPORT_FILE=f"{folder}/report", download=lambda _: self.release().encode(),
            run_cosign=lambda *_: None, docker=lambda command, *_: steps.append(command),
            save_release=lambda _: steps.append("save_release"),
        ), mock.patch.object(fleet.os, "sync", lambda: steps.append("sync")), contextlib.redirect_stdout(io.StringIO()):
            settings = {"releasesAddress": "http://192.0.2.1", "publicKeyFile": "key", "imageName": IMAGE_NAME}
            fleet.fetch_release(settings, "1.2.3", fleet.Report("update", "1.2.3", "1.2.2"))
        self.assertEqual(steps, ["pull", "pull", "sync", "save_release"])


class Files(unittest.TestCase):
    def test_the_mode_does_not_depend_on_the_umask(self):
        with tempfile.TemporaryDirectory() as folder:
            path = f"{folder}/status.json"
            before = os.umask(0o077)
            self.addCleanup(os.umask, before)
            fleet.write_json(path, {"version": "1.2.3"}, 0o644)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o644)
            self.assertEqual(fleet.read_json(path), {"version": "1.2.3"})
            self.assertEqual(os.listdir(folder), ["status.json"])


class Watching(unittest.TestCase):
    """The clock moves only when the program waits."""

    def watch(self, counts, healthy, until_healthy=False):
        clock = {"now": 0}
        rows = iter([counts[0], *counts])
        last = {}

        def inspect():
            last["count"] = next(rows, counts[-1])
            return {"web": {"restarts": last["count"], "running": True}, "worker": {"restarts": 7, "running": True}}

        with mock.patch.multiple(
            fleet, inspect_containers=inspect, answers=lambda: healthy(clock["now"]), describe_failure=lambda _: "why",
        ), mock.patch.object(fleet.time, "monotonic", lambda: clock["now"]), mock.patch.object(
            fleet.time, "sleep", lambda seconds: clock.update(now=clock["now"] + seconds),
        ):
            fleet.watch(120, until_healthy)
        return clock["now"]

    def test_healthy(self):
        self.assertEqual(self.watch([0], lambda now: now >= 5), 120)
        self.assertEqual(self.watch([0], lambda now: now >= 5, until_healthy=True), 5)

    def test_restarts_from_before_do_not_count(self):
        self.assertEqual(self.watch([9], lambda now: True, until_healthy=True), 0)

    def test_failures(self):
        for counts, healthy in (
            ([0], lambda now: False),
            ([0, 1, 2, 3], lambda now: False),
            ([0, 0, 0, 1], lambda now: True),
            ([0], lambda now: now < 100),
        ):
            with self.assertRaises(fleet.FleetError):
                self.watch(counts, healthy)


    def test_one_late_answer_at_the_end_is_not_a_failure(self):
        self.assertGreater(self.watch([0], lambda now: not 118 <= now <= 124), 120)


class Interrupted(unittest.TestCase):
    """What happens after the updater was cut off. Containers and the database are only recorded."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.calls = []
        self.fails = set()

        def database(*arguments):
            self.calls.append(arguments)
            if arguments[0] in self.fails:
                raise fleet.FleetError(f"{arguments[0]} failed")
            return "manual-2026-12-29T10-00-00.000Z.sqlite"

        def watch(*_, **__):
            self.calls.append(("watch",))
            if "watch" in self.fails:
                raise fleet.FleetError("not healthy")

        patches = mock.patch.multiple(
            fleet, STATE_FILE=f"{folder.name}/state", REPORT_FILE=f"{folder.name}/report", INSTALLED_FILE=f"{folder.name}/installed",
            RESERVE_FILE=f"{folder.name}/reserve", RELEASED_FILE=f"{folder.name}/released",
            COMPOSE_FILE=f"{folder.name}/compose", ENVIRONMENT_FILE=f"{folder.name}/environment", wait_for_answer=lambda: False,
            UNSAVED_REPORT_FILE=f"{folder.name}/unsaved", check_room=lambda *_, **__: None,
            BACKUP_FOLDER=folder.name, check_compose=lambda _: None, check_that_no_job_runs=lambda: None,
            run_database_command=database, watch=watch, compose=lambda *_, **__: None, use_release=lambda _: None,
            load_release=lambda _: None, start_containers=lambda: True, remove_leftover_commands=lambda: None,
            stop_containers=lambda: None, run=lambda *_, **__: mock.Mock(stdout=self.system_state),
        )
        self.system_state = "running\n"
        patches.start()
        self.addCleanup(patches.stop)
        with open(f"{folder.name}/before-update-x.sqlite", "w", encoding="ascii"):
            pass
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        self.state = {
            "current": {"version": "1.0.0", "name": "1.0.0", "built": False, "installedAt": days_from_now(-9)},
            "previous": None, "switching": {"action": "update", "from": "1.0.0", "to": "1.1.0", "backup": "before-update-x.sqlite"},
        }

    def report(self):
        return fleet.read_json(fleet.REPORT_FILE)

    def test_saves_the_present_database_before_it_goes_back(self):
        fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.calls, [("backup", "before-undo"), ("restore", "before-update-x.sqlite"), ("watch",)])
        self.assertIsNone(fleet.read_state()["switching"])
        self.assertEqual(self.report()["result"], "undone")

    def test_never_goes_back_twice(self):
        self.fails = {"watch"}
        with self.assertRaises(fleet.FleetError):
            fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["result"], "failed")
        self.assertIsNone(fleet.read_state()["switching"])
        self.calls.clear()
        fleet.finish_interrupted_switch(fleet.read_state())
        self.assertEqual(self.calls, [])

    def test_tries_again_when_the_data_could_not_be_put_back(self):
        self.fails = {"restore"}
        with self.assertRaises(fleet.FleetError):
            fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.state["switching"]["backup"], "before-update-x.sqlite")

    def test_leaves_fleet_alone_when_the_backup_is_gone(self):
        self.state["switching"]["backup"] = "before-update-y.sqlite"
        with self.assertRaisesRegex(fleet.FleetError, "is gone"):
            fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.calls, [])

    def restore_after_a_cut_off_change(self):
        chosen = "manual-2026-12-28T10-00-00.000Z.sqlite"
        make_database(f"{fleet.BACKUP_FOLDER}/{chosen}")
        fleet.write_state(self.state)
        fleet.restore(chosen)
        self.assertEqual(self.calls[-2:], [("restore", chosen), ("watch",)])
        self.assertIsNone(fleet.read_state()["switching"])
        self.assertEqual(self.report()["result"], "undone")
        self.assertIn(f"The database is the one from {chosen}", self.report()["message"])

    def test_refuses_a_copy_of_a_damaged_database_before_fleet_stops(self):
        with self.assertRaisesRegex(fleet.FleetError, "damaged database"):
            fleet.restore("damaged-2026-12-29T10-00-00.000Z.sqlite")
        self.assertEqual(self.calls, [])

    def test_the_owner_can_choose_another_backup_when_the_one_of_the_change_is_gone(self):
        self.state["switching"]["backup"] = "before-update-y.sqlite"
        self.restore_after_a_cut_off_change()

    def test_remembers_the_choice_of_the_owner_when_that_is_cut_off_too(self):
        self.state["switching"]["backup"] = "before-update-y.sqlite"
        self.fails = {"restore"}
        with self.assertRaises(fleet.FleetError):
            self.restore_after_a_cut_off_change()
        self.assertEqual(fleet.read_state()["switching"]["backup"], "manual-2026-12-28T10-00-00.000Z.sqlite")
        self.fails = set()
        fleet.finish_interrupted_switch(fleet.read_state())
        self.assertIn("The database is the one from manual-2026-12-28", self.report()["message"])

    def test_reports_a_restore_that_was_cut_off_as_a_restore(self):
        self.state["switching"]["action"] = "restore"
        fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["action"], "restore")

    def test_the_owner_can_choose_another_backup_when_the_one_of_the_change_is_damaged(self):
        def database(*arguments):
            self.calls.append(arguments)
            if arguments == ("restore", "before-update-x.sqlite"):
                raise fleet.FleetError("The backup is damaged")
            return "before-undo-2026-12-29T10-00-00.000Z.sqlite"

        with mock.patch.object(fleet, "run_database_command", database):
            self.restore_after_a_cut_off_change()

    def test_says_when_the_present_data_could_not_be_kept(self):
        self.fails = {"backup", "copy-damaged"}
        fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["result"], "undone")
        self.assertIn("could not be kept", self.report()["message"])

    def switch(self, action="update", complete=lambda _: {}):
        self.state["switching"] = None
        report = fleet.Report(action, "1.1.0", "1.0.0")
        fleet.switch(self.state, {"version": "1.1.0"}, report, "before-update", complete, restored_backup="wanted.sqlite")

    def test_a_result_that_cannot_be_saved_is_undone(self):
        def complete(_):
            raise OSError("No space left on device")

        with self.assertRaises(OSError):
            self.switch(complete=complete)
        self.assertEqual(self.report()["result"], "undone")

    def test_a_signal_undoes_a_change_and_a_second_one_does_not_stop_that(self):
        def interrupted_watch(*_, until_healthy=False):
            signal.raise_signal(signal.SIGTERM)
            signal.raise_signal(signal.SIGINT)

        for number in fleet.STOP_SIGNALS:
            self.addCleanup(signal.signal, number, signal.signal(number, fleet.stop_in_order))
        with mock.patch.object(fleet, "watch", interrupted_watch), self.assertRaises(KeyboardInterrupt):
            self.switch()
        self.assertEqual(self.report()["result"], "undone")
        self.assertIsNone(fleet.read_state()["switching"])

    def test_says_whether_the_owner_or_the_machine_stopped_it(self):
        def terminated_watch(*_, **__):
            signal.raise_signal(signal.SIGTERM)

        for system_state, said in (("running\n", "stopped by hand"), ("stopping\n", "shut down or restarted")):
            self.system_state = system_state
            for number in fleet.STOP_SIGNALS:
                self.addCleanup(signal.signal, number, signal.signal(number, fleet.stop_in_order))
            with self.subTest(system_state), mock.patch.object(fleet, "watch", terminated_watch):
                self.assertRaisesRegex(KeyboardInterrupt, said, self.switch)
                self.assertRegex(self.report()["message"], said)
                self.state["switching"] = {"action": "update", "from": "1.0.0", "to": "1.1.0", "backup": None}
                self.assertRaisesRegex(KeyboardInterrupt, said, fleet.finish_interrupted_switch, self.state)
        self.assertEqual(fleet.describe_stop(signal.SIGINT), fleet.STOPPED)

    def test_tries_an_undo_again_that_did_not_start_fleet_but_not_for_ever(self):
        def cannot_start():
            raise fleet.FleetError("Docker did not start worker")

        fleet.write_state(self.state)
        with mock.patch.object(fleet, "start_containers", cannot_start):
            for attempt in range(1, fleet.UNDO_ATTEMPTS + 2):
                with self.subTest(attempt=attempt), self.assertRaisesRegex(fleet.FleetError, "Docker did not start worker") as failure:
                    fleet.finish_interrupted_switch(fleet.read_state())
                self.assertEqual(isinstance(failure.exception, fleet.UnfinishedUndoError), attempt < fleet.UNDO_ATTEMPTS)
                self.assertTrue(fleet.read_state()["switching"])
                self.assertEqual(self.report()["result"], "failed")
        self.assertEqual([call[0] for call in self.calls], ["backup", "restore"])
        fleet.finish_interrupted_switch(fleet.read_state())
        self.assertEqual(self.report()["result"], "undone")
        self.assertIsNone(fleet.read_state()["switching"])

    def test_does_not_claim_that_a_damaged_database_was_put_back(self):
        self.fails = {"backup"}
        first = iter([KeyboardInterrupt()])

        def stopped_once(*_, **__):
            for error in first:
                raise error

        with mock.patch.object(fleet, "watch", stopped_once), self.assertRaises(KeyboardInterrupt):
            self.switch("restore")
        self.assertEqual(self.report()["result"], "undone")
        self.assertIn("damaged, so it was not put back. Its copy is manual-", self.report()["message"])

    def test_a_signal_during_an_old_undo_stops_what_was_asked_next(self):
        def interrupted_watch(*_, **__):
            signal.raise_signal(signal.SIGINT)

        with mock.patch.object(fleet, "watch", interrupted_watch), self.assertRaises(KeyboardInterrupt):
            fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["result"], "undone")

    def test_a_signal_after_the_change_is_complete_undoes_nothing(self):
        self.addCleanup(signal.signal, signal.SIGINT, signal.signal(signal.SIGINT, fleet.stop_in_order))
        self.addCleanup(signal.signal, signal.SIGTERM, signal.getsignal(signal.SIGTERM))

        @contextlib.contextmanager
        def signal_afterwards():
            yield []
            raise KeyboardInterrupt

        with mock.patch.object(fleet, "uninterruptible", signal_afterwards):
            self.switch()
        self.assertEqual([call for call in self.calls if call[0] == "watch"], [("watch",)])

    def test_a_full_disk_does_not_stop_an_undo(self):
        write = fleet.write_json

        def no_room_for_reports(path, *rest):
            if path == fleet.REPORT_FILE:
                raise disk_full()
            write(path, *rest)

        fleet.Report("update", "1.1.0", "1.0.0").phase("checking")
        with mock.patch.object(fleet, "write_json", no_room_for_reports):
            fleet.finish_interrupted_switch(self.state)
        self.assertIn(("restore", "before-update-x.sqlite"), self.calls)
        self.assertIsNone(self.report()["result"])

        fleet.finish_interrupted_switch(fleet.read_state())
        self.assertEqual(self.report()["result"], "undone")
        self.assertFalse(os.path.exists(fleet.UNSAVED_REPORT_FILE))

    def refuse_room(self, *_, **__):
        raise fleet.FleetError("too full")

    def test_a_full_disk_stops_a_change_before_fleet_is_stopped(self):
        with mock.patch.object(fleet, "check_room", self.refuse_room), self.assertRaisesRegex(fleet.FleetError, "too full"):
            self.switch()
        self.assertEqual(self.calls, [])
        self.assertIsNone(fleet.read_state()["switching"])

    def test_undoes_nothing_without_room_to_keep_the_data_of_a_fleet_that_works(self):
        with mock.patch.multiple(fleet, check_room=self.refuse_room, wait_for_answer=lambda: True):
            with self.assertRaisesRegex(fleet.DiskFullError, "A change was cut off, and the disk is too full"):
                fleet.finish_interrupted_switch(self.state)
            fleet.write_state(self.state)
            make_database(f"{fleet.BACKUP_FOLDER}/manual-2026-12-28T10-00-00.000Z.sqlite")
            with self.assertRaises(fleet.DiskFullError):
                fleet.restore("manual-2026-12-28T10-00-00.000Z.sqlite")
        self.assertEqual(self.calls, [])
        self.assertEqual(fleet.read_state()["switching"]["backup"], "before-update-x.sqlite")

    def test_never_replaces_the_data_of_a_fleet_that_was_used_without_a_copy(self):
        for error, raised in ((fleet.DiskFullError(), fleet.DiskFullError), (fleet.FleetError("no answer"), fleet.FleetError)):
            for is_running in (True, False):
                self.calls.clear()

                def database(*arguments, error=error):
                    self.calls.append(arguments)
                    if arguments[0] in ("backup", "copy-damaged"):
                        raise error

                for path in (fleet.COMPOSE_FILE, fleet.ENVIRONMENT_FILE):
                    fleet.write_file(path, "of the new version", 0o600)
                # Seen working now, or by an earlier try, which has replaced the files already.
                earlier = {"wasUsed": True, "runningFiles": fleet.read_running_files()}
                switching = {**self.state["switching"], **({} if is_running else earlier)}
                if not is_running:
                    fleet.write_file(fleet.COMPOSE_FILE, "of the old version", 0o600)
                started = []
                fleet.write_state({**self.state, "switching": switching})
                with self.subTest(error=error, is_running=is_running), mock.patch.multiple(
                    fleet, wait_for_answer=lambda is_running=is_running: is_running, run_database_command=database,
                    use_release=lambda _: fleet.write_file(fleet.COMPOSE_FILE, "of the old version", 0o600),
                    start_containers=lambda started=started: started.append(True),
                ), self.assertRaises(raised):
                    fleet.finish_interrupted_switch(fleet.read_state())
                self.assertNotIn("restore", [call[0] for call in self.calls])
                self.assertTrue(fleet.read_state()["switching"]["wasUsed"])
                self.assertEqual(fleet.read_running_files()[fleet.COMPOSE_FILE][0], "of the new version")
                self.assertEqual(started, [True])

    def test_a_copy_from_before_fleet_was_used_again_is_not_enough(self):
        self.state["switching"].update(wasUsed=True, isDataSaved=True)
        with mock.patch.object(fleet, "wait_for_answer", lambda: True):
            fleet.finish_interrupted_switch(self.state)
        self.assertIn(("backup", "before-undo"), self.calls)

    def test_notes_that_fleet_was_used_also_without_a_byte_free(self):
        write, tries = fleet.write_state, []

        def no_room_at_first(state):
            tries.append(state)
            if len(tries) == 1:
                raise disk_full()
            write(state)

        with mock.patch.multiple(fleet, write_state=no_room_at_first, release_reserve=mock.DEFAULT) as replaced:
            fleet.note_that_fleet_was_used(self.state)
        replaced["release_reserve"].assert_called_once()
        self.assertTrue(fleet.read_state()["switching"]["wasUsed"])

    def test_needs_no_backup_once_the_data_is_back(self):
        self.state["switching"].update(isDataBack=True, backup="deleted.sqlite", loss=" Lost.")
        fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["result"], "undone")
        self.assertIn(" Lost.", self.report()["message"])

    def test_the_reserve_does_not_grow_while_an_undo_waits(self):
        fleet.write_state(self.state)
        fleet.is_done()
        self.assertFalse(os.path.exists(fleet.RESERVE_FILE))

    def test_another_try_saves_and_restores_nothing_again(self):
        def cannot_start():
            raise fleet.DiskFullError

        fleet.write_state(self.state)
        for _ in range(3):
            with mock.patch.object(fleet, "start_containers", cannot_start), self.assertRaises(fleet.DiskFullError):
                fleet.finish_interrupted_switch(fleet.read_state())
        self.assertEqual([call for call in self.calls if call[0] in ("backup", "restore")], [
            ("backup", "before-undo"), ("restore", "before-update-x.sqlite"),
        ])
        fleet.finish_interrupted_switch(fleet.read_state())
        self.assertEqual(self.report()["result"], "undone")

    def test_brings_a_stopped_fleet_back_also_without_room(self):
        with mock.patch.object(fleet, "check_room", self.refuse_room):
            fleet.finish_interrupted_switch(self.state)
        self.assertEqual(self.report()["result"], "undone")

    def test_a_full_disk_is_not_taken_for_a_damaged_database(self):
        def database(*arguments):
            self.calls.append(arguments)
            if arguments[0] == "backup":
                raise fleet.DiskFullError

        with mock.patch.object(fleet, "run_database_command", database), self.assertRaises(fleet.DiskFullError):
            self.switch("restore")
        self.assertEqual(self.calls, [("backup", "before-update"), ("watch",)])
        self.assertIn("The disk of this machine is full", self.report()["message"])

    def test_a_damaged_database_can_be_replaced_but_not_updated(self):
        self.fails = {"backup"}
        self.switch("restore")
        self.assertEqual(self.calls[:3], [("backup", "before-update"), ("copy-damaged",), ("restore", "wanted.sqlite")])
        with self.assertRaisesRegex(fleet.FleetError, "backup failed"):
            self.switch("update")

    def test_gives_every_report_a_result(self):
        self.state["switching"] = None
        for action, installed_days_ago, result in (("update", 9, "refused"), ("update", -1, "succeeded"), ("restore", -1, "refused")):
            self.state["current"]["installedAt"] = days_from_now(-installed_days_ago)
            fleet.Report(action, "1.0.0", "0.9.0").phase("downloading")
            fleet.finish_interrupted_switch(self.state)
            self.assertEqual(self.report()["result"], result)
            self.assertEqual(fleet.read_json(fleet.INSTALLED_FILE)["installedAt"], self.state["current"]["installedAt"])
        self.assertEqual(self.calls, [])

    def test_a_request_before_the_first_installation(self):
        with self.assertRaisesRegex(fleet.FleetError, "not installed"):
            fleet.change_version({"current": None, "previous": None, "switching": None}, "1.0.0")


class Downgrades(unittest.TestCase):
    """What install does with an older version. Containers, downloads and the database are only recorded."""

    backup = "before-update-2026-12-29T10-00-00.000Z.sqlite"
    made_before = "before-go-back-2026-12-30T10-00-00.000Z.sqlite"

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.calls = []
        self.unhealthy = set()
        self.runs = "0.10.0"

        def use_release(release):
            self.runs = release["version"]
            self.calls.append(("use", self.runs))

        def database(*arguments):
            self.calls.append(arguments)
            return self.made_before

        def watch(*_, **__):
            if self.runs in self.unhealthy:
                raise fleet.FleetError("The database was made by a newer version")

        patches = mock.patch.multiple(
            fleet, STATE_FILE=f"{folder.name}/state", REPORT_FILE=f"{folder.name}/report", INSTALLED_FILE=f"{folder.name}/installed",
            RESERVE_FILE=f"{folder.name}/reserve", UNSAVED_REPORT_FILE=f"{folder.name}/unsaved", check_room=lambda *_, **__: None,
            SETTINGS_FILE=f"{folder.name}/settings", BACKUP_FOLDER=folder.name, check_compose=lambda _: None,
            check_that_no_job_runs=lambda: None, run_database_command=database, watch=watch, compose=lambda *_, **__: None,
            use_release=use_release, load_release=lambda name: {"version": name}, start_containers=lambda: True,
            remove_leftover_commands=lambda: None, stop_containers=lambda: None, remove_old_releases=lambda _: None,
            fetch_release=lambda _, version, __: {"version": version}, apply_settings=lambda _: self.calls.append(("settings",)),
        )
        patches.start()
        self.addCleanup(patches.stop)
        make_database(f"{folder.name}/{self.backup}")
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        fleet.write_state({
            "current": {"version": "0.10.0", "name": "0.10.0", "built": False, "installedAt": days_from_now(-1)},
            "previous": {"version": "0.9.0", "name": "0.9.0", "built": False, "backup": self.backup, "until": days_from_now(6)},
            "switching": None,
        })

    def test_refuses_an_older_version_unless_asked(self):
        with self.assertRaisesRegex(fleet.FleetError, "0.9.0 is older than the installed 0.10.0, so it was refused"):
            fleet.install("0.9.0")
        self.assertEqual(self.calls, [])
        self.assertEqual(fleet.read_state()["current"]["version"], "0.10.0")

    def test_the_role_only_uses_the_settings_when_a_newer_version_is_installed(self):
        fleet.install("0.9.0", keep_newer=True)
        self.assertEqual(self.calls, [("settings",)])
        self.assertEqual(fleet.read_state()["current"]["version"], "0.10.0")

    def test_makes_a_backup_and_keeps_the_present_data(self):
        fleet.install("0.9.0", allow_downgrade=True)
        self.assertEqual(self.calls, [("backup", "before-go-back"), ("use", "0.9.0")])
        state = fleet.read_state()
        self.assertEqual((state["current"]["version"], state["previous"], state["switching"]), ("0.9.0", None, None))
        self.assertEqual(fleet.read_json(fleet.REPORT_FILE)["result"], "succeeded")

    def test_starts_with_a_chosen_backup(self):
        fleet.install("0.9.0", allow_downgrade=True, backup=self.backup)
        self.assertEqual(self.calls, [("backup", "before-go-back"), ("use", "0.9.0"), ("restore", self.backup)])

    def test_undoes_a_version_that_cannot_read_the_database_and_says_what_to_do(self):
        self.unhealthy = {"0.9.0"}
        with self.assertRaisesRegex(fleet.FleetError, "Fleet 0.10.0 runs again.*fleet install 0.9.0 --allow-downgrade --backup <file>"):
            fleet.install("0.9.0", allow_downgrade=True)
        self.assertEqual(self.calls[-2:], [("use", "0.10.0"), ("restore", self.made_before)])
        self.assertEqual(fleet.read_state()["current"]["version"], "0.10.0")
        self.assertEqual(fleet.read_json(fleet.REPORT_FILE)["result"], "undone")

    def test_a_path_is_answered_with_the_form_that_works(self):
        with self.assertRaisesRegex(fleet.FleetError, "without its folder"):
            fleet.check_backup("/srv/copies/manual-2026-12-29T10-00-00.000Z.sqlite")

    def test_a_missing_backup_changes_nothing(self):
        with self.assertRaisesRegex(fleet.FleetError, "There is no"):
            fleet.install("0.9.0", allow_downgrade=True, backup="manual-2026-12-01T10-00-00.000Z.sqlite")
        self.assertEqual(self.calls, [])
        self.assertEqual(fleet.read_json(fleet.REPORT_FILE)["result"], "refused")

    def test_an_empty_backup_name_is_not_the_present_data(self):
        with self.assertRaisesRegex(fleet.FleetError, "Give the name of a file"):
            fleet.install("0.9.0", allow_downgrade=True, backup="")
        self.assertEqual(self.calls, [])

    def test_a_backup_does_not_replace_the_flag(self):
        with self.assertRaisesRegex(fleet.FleetError, "add --allow-downgrade"):
            fleet.install("0.9.0", backup=self.backup)
        self.assertEqual(self.calls, [])

    def test_the_flag_changes_nothing_for_the_same_or_a_newer_version(self):
        fleet.install("0.10.0", allow_downgrade=True)
        self.assertEqual(self.calls, [("settings",)])
        with self.assertRaisesRegex(fleet.FleetError, "only for a downgrade"):
            fleet.install("0.10.0", allow_downgrade=True, backup=self.backup)
        fleet.install("0.11.0", allow_downgrade=True)
        self.assertEqual(fleet.read_state()["current"]["version"], "0.11.0")
        self.assertEqual(fleet.read_state()["previous"]["version"], "0.10.0")


class BackupsFromElsewhere(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.backups = self.folder / "backups"
        self.backups.mkdir()
        self.given = self.folder / "my copy.sqlite"
        make_database(self.given)
        self.content = self.given.read_bytes()
        patches = mock.patch.multiple(
            fleet, BACKUP_FOLDER=str(self.backups), STATE_FILE=f"{folder.name}/state", check_room=mock.DEFAULT, log=mock.DEFAULT,
        )
        self.room = patches.start()["check_room"]
        self.addCleanup(patches.stop)
        (self.folder / "state").write_text(json.dumps(
            {"current": {"version": "0.1.0", "name": "0.1.0"}, "previous": None, "switching": None},
        ))

    def test_copies_it_under_a_name_that_can_be_restored(self):
        name = fleet.bring_backup(str(self.given))
        fleet.check_backup(name)
        # The app takes only names with milliseconds: `backupName` in src/server/backups/backups.ts.
        self.assertRegex(name, r"^[a-z-]+-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d\.\d{3}Z\.sqlite$")
        self.assertEqual((self.backups / name).read_bytes(), self.content)
        self.assertEqual((self.backups / name).stat().st_mode & 0o777, 0o600)
        self.assertEqual([path.name for path in self.backups.iterdir()], [name])
        self.room.assert_called_once_with(fleet.DATABASE_COPIES_OF_A_CHANGE, other_bytes=2 * len(self.content))

    def test_a_name_or_a_path_in_the_folder_is_not_copied(self):
        name = "manual-2026-12-29T10-00-00.000Z.sqlite"
        self.assertEqual(fleet.bring_backup(name), name)
        self.assertEqual(fleet.bring_backup(f"{self.backups}/{name}"), name)
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_refuses_what_is_no_backup(self):
        (self.folder / "link.sqlite").symlink_to(self.given)
        (self.folder / "settings.env").write_text("SECRET=1\n")
        os.mkfifo(self.folder / "pipe")
        for name, reason in (
            ("missing.sqlite", "cannot be read"), ("link.sqlite", "not of a link"), ("backups", "Is a directory"),
            ("settings.env", "not a database"), ("pipe", "not a database"), ("damaged-2026.sqlite", "damaged database"),
        ):
            with self.subTest(name), self.assertRaisesRegex(fleet.FleetError, reason):
                fleet.bring_backup(f"{self.folder}/{name}")
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_refuses_the_database_of_another_program_before_it_is_copied(self):
        for number, tables in enumerate(((), ("machine",), ("__drizzle_migrations",), ("moz_cookies",))):
            given = self.folder / f"other-{number}.sqlite"
            make_database(given, (*tables, "notes"))
            with self.subTest(tables), self.assertRaisesRegex(fleet.FleetError, "is not a database of Fleet"):
                fleet.bring_backup(str(given))
        self.assertEqual(list(self.backups.iterdir()), [])
        self.room.assert_not_called()

    def test_refuses_a_damaged_database_before_it_is_copied(self):
        self.given.write_bytes(fleet.DATABASE_START + b"rows")
        with self.assertRaisesRegex(fleet.FleetError, "is damaged, or not a database of Fleet"):
            fleet.bring_backup(str(self.given))
        self.assertEqual(list(self.backups.iterdir()), [])

    def test_reads_a_database_that_writes_ahead_without_making_files(self):
        with contextlib.closing(sqlite3.connect(self.given)) as database:
            database.execute("pragma journal_mode = wal")
        name = fleet.bring_backup(str(self.given))
        self.assertEqual([path.name for path in self.backups.iterdir()], [name])
        self.assertEqual(sorted(path.name for path in self.folder.glob("my copy*")), ["my copy.sqlite"])

    def test_a_name_is_checked_before_fleet_stops(self):
        name = "manual-2026-12-29T10-00-00.000Z.sqlite"
        make_database(self.backups / name, ("notes",))
        make_database(self.backups / "my-own.sqlite")
        for given, reason in (
            ("nofile.sqlite", f"There is no nofile.sqlite in {self.backups}"), (name, "not a database of Fleet"),
            ("my-own.sqlite", "does not have the name of a backup"), ("", "Give the name of a file"),
        ):
            with self.subTest(given), self.assertRaisesRegex(fleet.FleetError, reason), mock.patch.object(fleet, "switch") as switch:
                fleet.restore(given)
            switch.assert_not_called()
        self.assertEqual(len(list(self.backups.iterdir())), 2)

    def restore_and_fail(self, given, switching=None):
        def fail(state, *_, **__):
            fleet.write_json(fleet.STATE_FILE, {**state, "switching": switching})
            raise fleet.FleetError("The backup is damaged")

        with mock.patch.multiple(
            fleet, switch=fail, load_release=lambda _: {"version": "0.1.0"}, Report=mock.DEFAULT, refuse=mock.DEFAULT,
        ), self.assertRaisesRegex(fleet.FleetError, "The backup is damaged"):
            fleet.restore(given)

    def test_removes_the_copy_when_the_restore_fails(self):
        self.restore_and_fail(str(self.given))
        self.assertEqual(list(self.backups.iterdir()), [])
        self.assertTrue(self.given.exists())

        name = "manual-2026-12-29T10-00-00.000Z.sqlite"
        make_database(self.backups / name)
        self.restore_and_fail(name)
        self.restore_and_fail(f"{self.backups}/{name}")
        self.assertEqual([path.name for path in self.backups.iterdir()], [name])

        # The undo is still open and can need it.
        self.restore_and_fail(str(self.given), switching={"action": "restore"})
        self.assertEqual(len(list(self.backups.iterdir())), 2)

    def test_refuses_a_database_whose_newest_changes_are_in_another_file(self):
        (self.folder / "my copy.sqlite-wal").write_bytes(b"changes")
        with self.assertRaisesRegex(fleet.FleetError, "newest changes"):
            fleet.bring_backup(str(self.given))

    def test_makes_the_folder_before_the_first_backup(self):
        self.backups.rmdir()
        name = fleet.bring_backup(str(self.given))
        self.assertTrue((self.backups / name).exists())
        self.assertEqual(self.backups.stat().st_mode & 0o777, 0o700)

    def test_follows_no_link_in_the_place_of_the_folder(self):
        self.backups.rmdir()
        elsewhere = self.folder / "elsewhere"
        elsewhere.mkdir()
        self.backups.symlink_to(elsewhere)
        with self.assertRaisesRegex(fleet.FleetError, "not a folder that can be used"):
            fleet.bring_backup(str(self.given))
        self.assertEqual(list(elsewhere.iterdir()), [])

    def test_leaves_nothing_when_it_is_cut_off(self):
        for error in (disk_full(), KeyboardInterrupt()):
            with self.subTest(error), mock.patch.object(fleet.shutil, "copyfileobj", side_effect=error), self.assertRaises(type(error)):
                fleet.bring_backup(str(self.given))
            self.assertEqual(list(self.backups.iterdir()), [])

    def test_does_not_write_through_a_link_in_the_place_of_the_copy(self):
        moment = datetime.datetime(2026, 12, 30, tzinfo=datetime.timezone.utc)
        target = self.folder / "target"
        (self.backups / "from-elsewhere-2026-12-30T00-00-00.000Z.sqlite.unfinished").symlink_to(target)
        with mock.patch.object(fleet, "now", lambda: moment), self.assertRaises(FileExistsError):
            fleet.bring_backup(str(self.given))
        self.assertFalse(target.exists())


class Settings(unittest.TestCase):
    """What the Ansible role learns from the output, when Fleet is installed already."""

    def apply(self, content, containers_changed):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output, mock.patch.multiple(
            fleet, COMPOSE_FILE=f"{folder}/compose.yaml", ENVIRONMENT_FILE=f"{folder}/.env", describe_environment=lambda _: "A=1\n",
            load_release=lambda _: {"compose": "name: fleet\n"}, check_that_no_job_runs=lambda: None, watch=lambda *_, **__: None,
            start_containers=lambda: containers_changed, check_room=lambda *_, **__: None,
        ):
            fleet.write_file(fleet.ENVIRONMENT_FILE, "A=1\n", 0o600)
            if content is not None:
                fleet.write_file(fleet.COMPOSE_FILE, content, 0o644)
            with mock.patch.object(fleet, "write_installed"):
                fleet.apply_settings({"current": {"name": "1.0.0"}})
            self.assertEqual(fleet.read_text(fleet.COMPOSE_FILE), "name: fleet\n")
        return output.getvalue()

    def test_reports_a_repaired_file(self):
        for content in (None, "name: other\n"):
            self.assertRegex(self.apply(content, containers_changed=False), "^Repaired Fleet")

    def test_reports_started_containers(self):
        self.assertRegex(self.apply(None, containers_changed=True), "^Started Fleet")

    def test_reports_no_change(self):
        self.assertIn("Nothing changed", self.apply("name: fleet\n", containers_changed=False))


class Leftovers(unittest.TestCase):
    def test_waits_for_a_container_that_docker_is_removing(self):
        lists = iter(["abc\n", "abc\n", ""])
        commands = []

        def docker(*arguments, check=True):
            commands.append(arguments[0])
            if arguments[0] == "rm" and check:
                raise fleet.FleetError("removal is already in progress")
            return mock.Mock(stdout=next(lists) if arguments[0] == "ps" else "")

        with mock.patch.object(fleet, "docker", docker), mock.patch.object(fleet.time, "sleep"):
            fleet.remove_leftover_commands()
        self.assertEqual(commands, ["ps", "rm", "ps", "rm", "ps"])


class Room(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = folder.name
        patches = mock.patch.multiple(
            fleet, SHARED_FOLDER=folder.name, UPDATER_FOLDER=folder.name, IMAGE_FOLDER=folder.name, DATABASE_FILES=(f"{folder.name}/database",),
            RESERVE_FILE=f"{folder.name}/reserve", RELEASED_FILE=f"{folder.name}/released",
            REPORT_FILE=f"{folder.name}/report", UNSAVED_REPORT_FILE=f"{folder.name}/unsaved",
            RESERVE_BYTES=8192, RELEASE_BYTES=4096, RESERVE_STEP_BYTES=4096, count_image_bytes=lambda: 500 * fleet.MEGABYTE,
        )
        patches.start()
        self.addCleanup(patches.stop)
        self.output = io.StringIO()
        output = contextlib.redirect_stdout(self.output)
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)

    def test_counts_the_copies_of_the_database_and_the_images(self):
        fleet.keep_reserve()
        with open(f"{self.folder}/database", "wb") as file:
            file.truncate(100 * fleet.MEGABYTE)
        for free, copies, with_images, is_enough in (
            (200, 0, False, True), (199, 0, False, False), (500, 3, False, True), (499, 3, False, False),
            (1000, 3, True, True), (999, 3, True, False),
        ):
            with self.subTest(free=free, copies=copies), mock.patch.object(
                fleet, "count_free_bytes", lambda _, free=free: free * fleet.MEGABYTE,
            ):
                if is_enough:
                    fleet.check_room(copies, with_images)
                else:
                    with self.assertRaisesRegex(fleet.FleetError, "Nothing was changed"):
                        fleet.check_room(copies, with_images)

    def test_keeps_space_and_gives_it_away_only_when_the_disk_is_full(self):
        self.assertTrue(fleet.keep_reserve())
        self.assertEqual(os.stat(fleet.RESERVE_FILE).st_size, 8192)
        fleet.release_reserve()
        self.assertTrue(os.path.exists(fleet.RESERVE_FILE))
        with mock.patch.object(fleet.os, "posix_fallocate", side_effect=disk_full()):
            fleet.release_reserve()
            self.assertEqual(os.stat(fleet.RESERVE_FILE).st_size, 4096)
            fleet.release_reserve()
            self.assertEqual(os.stat(fleet.RESERVE_FILE).st_size, 0)
            fleet.release_reserve()
        self.assertFalse(fleet.keep_reserve(), "taken back while the other containers still start")
        os.utime(fleet.RELEASED_FILE, (0, 0))
        self.assertTrue(fleet.keep_reserve())
        self.assertEqual(sorted(os.listdir(self.folder)), ["released", "reserve"])

    def test_leaves_the_app_what_the_owner_just_freed(self):
        for free, is_taken in ((1, False), (fleet.APP_ROOM_BYTES, False), (0, True)):
            with self.subTest(free=free), mock.patch.object(fleet, "count_free_bytes", lambda _, free=free: free):
                self.assertEqual(fleet.keep_reserve(), is_taken)

    def test_takes_what_there_is(self):
        with mock.patch.object(fleet.os, "posix_fallocate", side_effect=disk_full()):
            self.assertFalse(fleet.keep_reserve())
            self.assertFalse(fleet.is_done())
        self.assertTrue(fleet.is_done())

    def test_a_file_that_did_not_fit_leaves_nothing(self):
        with mock.patch.object(fleet.os, "fsync", side_effect=disk_full()), self.assertRaises(OSError):
            fleet.write_file(f"{self.folder}/state", "text", 0o600)
        self.assertEqual(os.listdir(self.folder), [])

    def run_main(self, command, error):
        """Its exit code and what it says."""
        errors = io.StringIO()
        with mock.patch.multiple(fleet, LOCK_FILE=f"{self.folder}/lock", run_command=mock.Mock(side_effect=error)), mock.patch.object(
            fleet.os, "geteuid", lambda: 0,
        ), mock.patch.object(fleet.signal, "signal"), mock.patch.object(fleet, "run") as run, mock.patch.object(
            fleet.sys, "argv", ["fleet", command, *(["1.0.0"] if command == "install" else [])],
        ), contextlib.redirect_stderr(errors), self.assertRaises(SystemExit) as ended:
            fleet.main()
        return ended.exception.code, errors.getvalue(), run.called

    def test_a_full_disk_gives_a_plain_message_and_another_try(self):
        for error in (disk_full(), fleet.DiskFullError()):
            self.assertEqual(self.run_main("handle-request", error), (75, f"Error: {fleet.DISK_FULL}\n", False))
        self.assertEqual(self.run_main("backup", disk_full()), (1, f"Error: {fleet.DISK_FULL}\n", True))
        self.assertEqual(self.run_main("handle-request", fleet.FleetError("refused")), (1, "Error: refused\n", False))
        self.assertEqual(self.run_main("handle-request", None), (0, "", False))

    def test_an_undo_that_is_not_finished_is_tried_again(self):
        error = fleet.UnfinishedUndoError("not started")
        self.assertEqual(self.run_main("handle-request", error), (75, "Error: not started\n", False))
        self.assertEqual(self.run_main("install", error), (1, "Error: not started\n", True))

    def test_other_errors_of_a_file_are_not_hidden(self):
        with mock.patch.multiple(fleet, LOCK_FILE=f"{self.folder}/lock", run_command=mock.Mock(side_effect=PermissionError())):
            with mock.patch.object(fleet.os, "geteuid", lambda: 0), mock.patch.object(fleet.signal, "signal"), mock.patch.object(
                fleet.sys, "argv", ["fleet", "backup"],
            ), self.assertRaises(PermissionError):
                fleet.main()

    def test_recognizes_a_full_disk_in_the_answer_of_a_program(self):
        for text in (
            "Error response from daemon: mkdir /var/lib/docker/x: no space left on device", "database or disk is full",
            "ENOSPC: no space left on device, copyfile", "The disk of the Fleet host is full, so nothing was saved.",
            "The disk of the central machine is full, so nothing was saved.",
        ):
            with self.assertRaises(fleet.DiskFullError):
                fleet.run("sh", "-c", 'echo "$1" >&2; exit 1', "sh", text)
        with self.assertRaises(fleet.FleetError) as other:
            fleet.run("sh", "-c", "echo broken >&2; exit 1")
        self.assertNotIsInstance(other.exception, fleet.DiskFullError)


class Containers(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.output = io.StringIO()
        output = contextlib.redirect_stdout(self.output)
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        release = {"version": "1.0.0", "compose": "name: fleet\n", "images": {}}
        self.steps = []
        patches = mock.patch.multiple(
            fleet, STATE_FILE=f"{folder.name}/state", REPORT_FILE=f"{folder.name}/report", INSTALLED_FILE=f"{folder.name}/installed",
            RESERVE_FILE=f"{folder.name}/reserve", RELEASED_FILE=f"{folder.name}/released", UNSAVED_REPORT_FILE=f"{folder.name}/unsaved",
            COMPOSE_FILE=f"{folder.name}/compose", ENVIRONMENT_FILE=f"{folder.name}/environment", BACKUP_FOLDER=folder.name,
            take_request=lambda: None, LOCK_FILE=f"{folder.name}/lock", SHARED_FOLDER=folder.name,
            describe_environment=lambda _: "A=1\n", load_release=lambda _: release, check_room=lambda *_, **__: None,
            remove_leftover_commands=lambda: None, check_that_no_job_runs=lambda: None, describe_failure=lambda _: "why",
            answers=lambda: self.fake.containers.get("fleet-web-1") == "running", run_database_command=self.database,
        )
        patches.start()
        self.addCleanup(patches.stop)
        clock = {"now": 0}
        for name, replacement in (
            ("sleep", lambda seconds: clock.update(now=clock["now"] + seconds)), ("monotonic", lambda: clock["now"]),
        ):
            patch = mock.patch.object(fleet.time, name, replacement)
            patch.start()
            self.addCleanup(patch.stop)
        self.current = {"version": "1.0.0", "name": "1.0.0", "built": False, "installedAt": days_from_now(-9)}
        self.backup = "before-update-2026-12-29T10-00-00.000Z.sqlite"
        make_database(f"{folder.name}/{self.backup}")

    def database(self, *arguments):
        self.assertNotIn("running", self.fake.containers.values(), "the database was used while Fleet ran")
        self.steps.append(arguments[0])
        return "before-undo-2026-12-29T10-00-00.000Z.sqlite"

    def use(self, containers, **details):
        self.fake = FakeDocker(containers, **details)
        patch = mock.patch.object(fleet, "docker", self.fake.docker)
        patch.start()
        self.addCleanup(patch.stop)

    def write_state(self, is_cut_off):
        switching = {"action": "update", "from": "1.0.0", "to": "1.1.0", "backup": self.backup} if is_cut_off else None
        fleet.write_state({"current": self.current, "previous": None, "switching": switching})

    def test_tells_the_page_the_version_of_the_last_setup(self):
        self.use(BOTH_RUN)
        settings = pathlib.Path(fleet.STATE_FILE).with_name("settings")
        with mock.patch.object(fleet, "SETTINGS_FILE", str(settings)):
            for content, version in (
                (None, None), ("", None), ("[]", None), ('{"setupVersion": "../x"}', None), ('{"setupVersion": "1.0.0"}', "1.0.0"),
            ):
                with self.subTest(content):
                    if content is not None:
                        settings.write_text(content)
                    self.write_state(is_cut_off=False)
                    self.assertEqual(fleet.read_json(fleet.INSTALLED_FILE)["setupVersion"], version)
            # The setup alone became newer, so nothing else changes.
            settings.write_text('{"setupVersion": "1.1.0"}')
            fleet.apply_settings(fleet.read_state())
            self.assertEqual(fleet.read_json(fleet.INSTALLED_FILE)["setupVersion"], "1.1.0")
            with mock.patch.object(fleet, "write_installed", side_effect=disk_full()):
                fleet.apply_settings(fleet.read_state())

    def test_stops_the_new_version_before_the_data_is_put_back(self):
        self.use(BOTH_RUN)
        self.write_state(is_cut_off=False)
        state = fleet.read_state()

        def unhealthy_once(*_, **__):
            if state["switching"]:
                raise fleet.FleetError("not healthy")

        with mock.patch.multiple(fleet, watch=unhealthy_once, check_compose=lambda _: None), self.assertRaisesRegex(
            fleet.FleetError, "not healthy",
        ):
            fleet.switch(state, fleet.load_release("1.1.0"), fleet.Report("update", "1.1.0", "1.0.0"), "before-update", lambda _: {})
        self.assertEqual(self.steps, ["backup", "restore"])
        self.assertEqual(self.fake.containers, BOTH_RUN)

    def test_the_worker_has_time_to_end_before_it_is_killed(self):
        compose = pathlib.Path(__file__).parents[1].joinpath("files/compose.yaml").read_text(encoding="utf-8")
        worker = compose[compose.index("\n  worker:\n    <<"):compose.index("\nnetworks:")]
        self.assertIn("\n    stop_grace_period: 1m\n", worker)
        self.use(BOTH_RUN)
        fleet.stop_containers()
        stops = [command for command in self.fake.commands if "stop" in command]
        # A limit on the command would win over the one in the file.
        self.assertEqual([command[-1] for command in stops], ["stop"])
        # A container is only removed by force when it has ended.
        self.assertLess(self.fake.commands.index(stops[0]), next(
            index for index, command in enumerate(self.fake.commands) if command[0] == "rm"
        ))

    def test_a_container_that_cannot_be_removed_is_reported_and_tried_again(self):
        self.use({"fleet-web-1": "dead"}, cannot_remove={"fleet-web-1"})
        self.write_state(is_cut_off=True)
        self.assertRaises(fleet.UnfinishedUndoError, fleet.handle_request)
        self.assertEqual(fleet.read_json(fleet.REPORT_FILE)["result"], "failed")
        self.assertEqual(self.steps, [])

    def test_waits_for_space_when_fleet_cannot_be_started_either(self):
        self.use(BOTH_RUN, cannot_start=set(fleet.SERVICES) | set(BOTH_RUN))
        self.write_state(is_cut_off=True)

        def no_room(*_):
            raise fleet.DiskFullError

        with mock.patch.object(fleet, "run_database_command", no_room):
            self.assertRaisesRegex(fleet.DiskFullError, "A change was cut off", fleet.handle_request)
        self.assertTrue(fleet.read_state()["switching"])

    def test_forgets_a_loss_when_a_later_try_could_save_the_data(self):
        self.use(BOTH_RUN)
        self.write_state(is_cut_off=True)
        state = fleet.read_state()
        state["switching"]["loss"] = " It could not be kept."
        fleet.write_state(state)
        fleet.handle_request()
        self.assertNotIn("could not be kept", fleet.read_json(fleet.REPORT_FILE)["message"])

    def test_a_choice_of_the_owner_gets_all_attempts(self):
        self.use(BOTH_RUN, cannot_start={"fleet-worker-1"})
        self.write_state(is_cut_off=True)
        state = fleet.read_state()
        state["switching"]["failures"] = fleet.UNDO_ATTEMPTS
        fleet.write_state(state)
        self.assertRaises(fleet.UnfinishedUndoError, fleet.restore, self.backup)
        self.assertEqual(fleet.read_state()["switching"]["failures"], 1)

    def test_a_fleet_that_runs_and_does_not_work_is_an_error(self):
        for answers, containers, said in (
            (False, BOTH_RUN, "Fleet was not healthy after 60 seconds. why"), (True, {**BOTH_RUN, "fleet-worker-1": "restarting"}, "Fleet was not healthy"),
        ):
            self.use(containers)
            self.write_state(is_cut_off=False)
            with self.subTest(said), mock.patch.object(fleet, "answers", lambda answers=answers: answers):
                self.assertRaisesRegex(fleet.FleetError, said, fleet.handle_request)

    def test_a_stopped_fleet_starts_also_with_little_space(self):
        self.use({"fleet-web-1": "exited"})
        self.write_state(is_cut_off=False)
        with mock.patch.object(fleet, "check_room", mock.Mock(side_effect=fleet.FleetError("too full"))):
            fleet.handle_request()
        self.assertEqual(self.fake.containers, BOTH_RUN)

    def test_a_removed_leftover_counts_as_a_change(self):
        self.use(CUT_OFF_STATES["a dead replacement"])
        self.assertTrue(fleet.start_containers())
        self.assertFalse(fleet.start_containers())

    def test_undoes_a_change_whatever_state_it_left(self):
        for name, containers in CUT_OFF_STATES.items():
            with self.subTest(name):
                self.steps.clear()
                self.use(containers)
                self.write_state(is_cut_off=True)
                fleet.handle_request()
                self.assertEqual(self.fake.containers, BOTH_RUN)
                self.assertEqual(self.steps, ["backup", "restore"])
                self.assertIsNone(fleet.read_state()["switching"])
                self.assertEqual(fleet.read_json(fleet.REPORT_FILE)["result"], "undone")

    def test_starts_what_is_stopped_also_without_a_change_to_undo(self):
        for name, containers in CUT_OFF_STATES.items():
            with self.subTest(name):
                self.use(containers)
                self.write_state(is_cut_off=False)
                fleet.handle_request()
                self.assertEqual(self.fake.containers, BOTH_RUN)
        self.assertEqual(self.steps, [])

    def test_leaves_a_fleet_that_works_alone(self):
        self.use(BOTH_RUN)
        self.write_state(is_cut_off=False)
        fleet.handle_request()
        self.assertEqual({command[0] for command in self.fake.commands}, {"ps", "container"})

    def test_starts_what_is_stopped_after_a_refusal(self):
        self.use({"fleet-web-1": "running", "fleet-worker-1": "exited"})
        self.write_state(is_cut_off=False)
        with mock.patch.object(fleet, "take_request", lambda: "0.9.0"):
            self.assertRaisesRegex(fleet.FleetError, "is older", fleet.handle_request)
        self.assertEqual(self.fake.containers, BOTH_RUN)

    def test_an_undo_that_starts_only_one_container_is_not_finished(self):
        self.use(CUT_OFF_STATES["the old web is there"], cannot_start={"fleet-worker-1"})
        self.write_state(is_cut_off=True)
        self.assertRaisesRegex(fleet.UnfinishedUndoError, "Docker did not start worker", fleet.handle_request)
        self.assertTrue(fleet.read_state()["switching"]["isDataBack"])
        self.fake.cannot_start.clear()
        fleet.handle_request()
        self.assertEqual(self.fake.containers, BOTH_RUN)
        self.assertEqual(self.steps, ["backup", "restore"])

    def test_removes_a_container_that_docker_lost_track_of(self):
        for state in ("exited", "running"):
            with self.subTest(state):
                self.use({"fleet-web-1": state, "fleet-worker-1": "running"}, unlisted={"fleet-web-1"})
                self.assertTrue(fleet.start_containers())
                self.assertEqual([command[-1] for command in self.fake.commands if command[0] == "rm"], ["id-of-fleet-web-1"])

    def test_never_removes_the_container_of_somebody_else(self):
        self.use({"fleet-web-1": "exited", "fleet-worker-1": "running"})
        self.fake.foreign = {"fleet-web-1"}
        self.assertEqual(fleet.list_unusable_containers(), [])
        fleet.stop_containers()
        self.assertEqual(self.fake.containers, {"fleet-web-1": "exited"})

    def test_a_container_that_fails_is_left_to_docker(self):
        self.use({"fleet-web-1": "running", "fleet-worker-1": "restarting"})
        self.assertEqual(fleet.list_unusable_containers(), [])
        self.assertEqual(fleet.inspect_containers()["worker"], {"restarts": 0, "started": True, "running": False})

    def test_removes_a_container_that_docker_cannot_describe(self):
        self.use(BOTH_RUN)
        docker = self.fake.docker

        def damaged(*arguments, **options):
            result = docker(*arguments, **options)
            if arguments[0] == "ps":
                self.fake.commands.append(("listed",))
                if not any(command[0] == "rm" for command in self.fake.commands):
                    result.stdout += "\n" + "f" * 64
            return result

        self.fake.containers["f" * 64] = "dead"
        self.fake.unlisted = {"f" * 64}
        describe = self.fake.describe
        with mock.patch.object(fleet, "docker", damaged), mock.patch.object(self.fake, "describe", lambda name: (
            {**describe("fleet-web-1"), "Id": "other", "Config": {"Labels": None}} if name == "f" * 64 else describe(name)
        )):
            fleet.start_containers()
        self.assertEqual([command[-1] for command in self.fake.commands if command[0] == "rm"], ["f" * 64])

    def test_the_first_try_notes_what_ran_also_when_fleet_was_slow(self):
        self.use(BOTH_RUN, cannot_remove={"fleet-web-1"})
        self.write_state(is_cut_off=True)
        fleet.write_file(fleet.COMPOSE_FILE, "of the new version", 0o644)
        with mock.patch.object(fleet, "wait_for_answer", lambda: False):
            self.assertRaises(fleet.UnfinishedUndoError, fleet.handle_request)
        self.assertRaises(fleet.UnfinishedUndoError, fleet.handle_request)
        self.assertEqual(fleet.read_state()["switching"]["runningFiles"][fleet.COMPOSE_FILE][0], "of the new version")

    def test_another_backup_does_not_replace_newer_data_without_a_copy(self):
        self.use(BOTH_RUN, cannot_start={"fleet-worker-1"})
        self.write_state(is_cut_off=True)
        self.assertRaises(fleet.UnfinishedUndoError, fleet.handle_request)
        self.steps.clear()
        with mock.patch.object(fleet, "wait_for_answer", lambda: False):
            self.assertRaises(fleet.UnfinishedUndoError, fleet.restore, self.backup)
        self.assertEqual(self.steps, ["backup", "restore"])

    def test_gives_up_on_a_container_that_cannot_be_removed(self):
        self.use({"fleet-web-1": "dead"}, cannot_remove={"fleet-web-1"})
        self.assertRaisesRegex(fleet.FleetError, "cannot remove fleet-web-1", fleet.start_containers)

    def test_the_container_that_runs_counts_while_another_replaces_it(self):
        self.use({f"{OLD_WEB}_fleet-web-1": "created", **BOTH_RUN})
        self.assertTrue(fleet.inspect_containers()["web"]["running"])

    def status(self):
        """Its exit code and the lines that say what is wrong."""
        self.output.truncate(0)
        self.output.seek(0)
        status = 0
        try:
            fleet.show_status()
        except SystemExit as ended:
            status = ended.code
        return status, [line for line in self.output.getvalue().splitlines() if line.startswith(("Problem:", "Now:"))]

    def test_status_names_the_repair(self):
        for name, containers in CUT_OFF_STATES.items():
            for is_cut_off, meaning in ((True, "A change was cut off"), (False, "not started completely")):
                with self.subTest(name, is_cut_off=is_cut_off):
                    self.use(containers)
                    self.write_state(is_cut_off)
                    status, problems = self.status()
                    self.assertEqual(status, 1)
                    self.assertRegex(problems[-1], f"{meaning}.*: sudo systemctl restart fleet-updater$")

    def test_status_of_a_fleet_that_works(self):
        self.use(BOTH_RUN)
        self.write_state(is_cut_off=False)
        self.assertEqual(self.status(), (0, []))

    def test_status_has_the_backups_of_pulse_only_where_pulse_is(self):
        self.use(BOTH_RUN)
        self.write_state(is_cut_off=False)
        program = pathlib.Path(tempfile.mkdtemp()) / "fleet-pulse-backup"
        self.addCleanup(program.parent.rmdir)
        with mock.patch.object(fleet, "PULSE_BACKUP_PROGRAM", str(program)):
            self.assertEqual(self.status(), (0, []))
            self.assertNotIn("Pulse", self.output.getvalue())
            self.addCleanup(program.unlink)
            for answer, problems in (
                ('{"lines": ["Pulse backup: one"], "problems": []}', []),
                ('{"lines": ["Pulse backup: one"], "problems": ["Pulse is stopped"]}', ["Problem:      Pulse is stopped"]),
                ("broken", ["Problem:      The backups of Pulse cannot be read: Expecting value: line 1 column 1 (char 0)"]),
            ):
                program.write_text(f"#!/bin/sh\necho '{answer}'\n")
                program.chmod(0o700)
                with mock.patch.object(fleet, "run", REAL_RUN):
                    self.assertEqual(self.status(), (int(bool(problems)), problems))

    def test_status_during_a_change(self):
        self.use({"fleet-web-1": "exited", "fleet-worker-1": "exited"})
        self.write_state(is_cut_off=True)
        with mock.patch.object(fleet, "is_changing", lambda: True):
            self.assertRegex(self.status()[1][0], "another command is working")


class PulseBackups(unittest.TestCase):
    """The program for the backups of Pulse takes over, with its own lock and signals."""

    def run_fleet(self, *arguments, is_installed=True, backup_fails=False):
        done = []

        def run_command(options):
            done.append(f"fleet {options.command}")
            if backup_fails:
                raise fleet.FleetError("The backup failed")

        def execute(path, given):
            done.append(" ".join(given[1:]))
            raise SystemExit(0)

        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        program = pathlib.Path(folder.name) / "program"
        if is_installed:
            program.touch()
        with mock.patch.multiple(
            fleet, PULSE_BACKUP_PROGRAM=str(program), LOCK_FILE=f"{folder.name}/lock", run_command=run_command, is_done=lambda: True,
        ), mock.patch.object(os, "execv", execute), mock.patch.object(os, "geteuid", lambda: 0), mock.patch.object(
            signal, "signal"), mock.patch.object(sys, "argv", ["fleet", *arguments]), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as ended:
                fleet.main()
        return done, ended.exception.code

    def test_a_backup_is_followed_by_the_one_of_pulse(self):
        self.assertEqual(self.run_fleet("backup"), (["fleet backup", "backup"], 0))
        self.assertEqual(self.run_fleet("backup", is_installed=False), (["fleet backup"], 0))
        self.assertEqual(self.run_fleet("backup", backup_fails=True), (["fleet backup"], 1))

    def test_a_restore_goes_by_the_name_of_the_file(self):
        name = "pulse-manual-2026-12-31T08-30-00.000Z.tar.gz"
        self.assertEqual(self.run_fleet("restore", name), ([f"restore {name}"], 0))
        self.assertEqual(self.run_fleet("restore", name, is_installed=False), ([], 1))
        self.assertEqual(self.run_fleet("restore", "manual-2026-12-31T08-30-00.000Z.sqlite"), (["fleet restore"], 0))


class Busy(unittest.TestCase):
    def test_only_a_running_job_is_a_reason_to_refuse(self):
        for is_running, answer, is_refused in ((True, "busy", True), (True, "idle", False), (False, "busy", False), (True, None, False)):
            def command(*_, answer=answer):
                if answer is None:
                    raise fleet.FleetError("file is not a database")
                return answer

            with self.subTest(answer=answer), mock.patch.multiple(
                fleet, run_database_command=command, inspect_containers=lambda is_running=is_running: {"worker": {"running": is_running}},
            ), contextlib.redirect_stdout(io.StringIO()):
                if is_refused:
                    self.assertRaises(fleet.FleetError, fleet.check_that_no_job_runs)
                else:
                    fleet.check_that_no_job_runs()


class Hostile(unittest.TestCase):
    def test_the_health_check_does_not_follow_the_app_elsewhere(self):
        asked = []

        class Server(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                asked.append(self.path)
                self.send_response(302 if self.path == "/healthz" else 200)
                self.send_header("Location", "/secret")
                self.end_headers()

            def log_message(self, *_):
                pass

        server = http.server.HTTPServer(("127.0.0.1", 0), Server)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        with mock.patch.object(fleet, "HEALTH_ADDRESS", f"http://127.0.0.1:{server.server_port}/healthz"):
            self.assertFalse(fleet.answers())
        self.assertEqual(asked, ["/healthz"])

    def test_text_from_the_app_cannot_control_the_terminal(self):
        self.assertEqual(fleet.printable("a\x1b[2Jb\nc\u202e"), "a [2Jb\nc ")


if __name__ == "__main__":
    unittest.main()
