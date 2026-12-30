"""Tests for the decisions of the fleet command. Run: python3 -m unittest discover bootstrap/roles/fleet_app/tests

What it does to containers is tested on a real machine: see docs/testing.md.
"""

import contextlib
import datetime
import http.server
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import signal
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

IMAGE_NAME = "ghcr.io/example/fleet"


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
            BACKUP_FOLDER=folder.name, check_compose=lambda _: None, check_that_no_job_runs=lambda: None,
            run_database_command=database, watch=watch, compose=lambda *_, **__: None, use_release=lambda _: None,
            load_release=lambda _: None, start_containers=lambda: True, remove_leftover_commands=lambda: None,
        )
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
        with open(f"{fleet.BACKUP_FOLDER}/{chosen}", "w", encoding="ascii"):
            pass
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
                raise OSError("No space left on device")
            write(path, *rest)

        with mock.patch.object(fleet, "write_json", no_room_for_reports):
            fleet.finish_interrupted_switch(self.state)
        self.assertIn(("restore", "before-update-x.sqlite"), self.calls)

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
            SETTINGS_FILE=f"{folder.name}/settings", BACKUP_FOLDER=folder.name, check_compose=lambda _: None,
            check_that_no_job_runs=lambda: None, run_database_command=database, watch=watch, compose=lambda *_, **__: None,
            use_release=use_release, load_release=lambda name: {"version": name}, start_containers=lambda: True,
            remove_leftover_commands=lambda: None, remove_old_releases=lambda _: None,
            fetch_release=lambda _, version, __: {"version": version}, apply_settings=lambda _: self.calls.append(("settings",)),
        )
        patches.start()
        self.addCleanup(patches.stop)
        (pathlib.Path(folder.name) / self.backup).touch()
        output = contextlib.redirect_stdout(io.StringIO())
        output.__enter__()
        self.addCleanup(output.__exit__, None, None, None)
        fleet.write_state({
            "current": {"version": "0.10.0", "name": "0.10.0", "built": False, "installedAt": days_from_now(-1)},
            "previous": {"version": "0.9.0", "name": "0.9.0", "built": False, "backup": self.backup, "until": days_from_now(6)},
            "switching": None,
        })

    def test_keeps_the_newer_version_unless_asked(self):
        fleet.install("0.9.0")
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


class Settings(unittest.TestCase):
    """What the Ansible role learns from the output, when Fleet is installed already."""

    def apply(self, content, containers_changed):
        with tempfile.TemporaryDirectory() as folder, contextlib.redirect_stdout(io.StringIO()) as output, mock.patch.multiple(
            fleet, COMPOSE_FILE=f"{folder}/compose.yaml", ENVIRONMENT_FILE=f"{folder}/.env", describe_environment=lambda _: "A=1\n",
            load_release=lambda _: {"compose": "name: fleet\n"}, check_that_no_job_runs=lambda: None, watch=lambda *_, **__: None,
            start_containers=lambda: containers_changed,
        ):
            fleet.write_file(fleet.ENVIRONMENT_FILE, "A=1\n", 0o600)
            if content is not None:
                fleet.write_file(fleet.COMPOSE_FILE, content, 0o644)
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


class Containers(unittest.TestCase):
    def test_a_backup_at_the_same_time_is_not_taken_for_fleet(self):
        def docker(*arguments, **_):
            if arguments[0] == "inspect":
                self.assertEqual(arguments, ("inspect", "new"))
                return mock.Mock(stdout=json.dumps([{"State": {"Running": True, "Restarting": False}, "RestartCount": 2}]))
            self.assertIn("label=com.docker.compose.oneoff=False", arguments)
            return mock.Mock(stdout="new\nold\n" if "label=com.docker.compose.service=web" in arguments else "")

        with mock.patch.object(fleet, "docker", docker):
            containers = fleet.inspect_containers()
        self.assertEqual(containers["web"], {"restarts": 2, "running": True})
        self.assertEqual(containers["worker"], {"restarts": 0, "running": False})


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
