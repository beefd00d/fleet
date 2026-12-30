"""Tests for the decisions of the fleet command. Run: python3 -m unittest discover bootstrap/roles/fleet_app/tests

What it does to containers is tested on a real machine: see docs/testing.md.
"""

import contextlib
import datetime
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import sys
import tempfile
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
            ("0.11.0", {"current": None, "previous": None, "switching": None}),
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


if __name__ == "__main__":
    unittest.main()
