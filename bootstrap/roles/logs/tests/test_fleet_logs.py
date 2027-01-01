"""The program that looks after the way of the logs. systemd, the journal and vlagent are played.

    python3 -m unittest discover bootstrap/roles/logs/tests
"""
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

FILE = pathlib.Path(__file__).resolve().parent.parent / "files" / "fleet-logs"
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("fleet_logs", str(FILE))
logs = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_logs", loader))
loader.exec_module(logs)

FIRST, SECOND, THIRD = (f"http://192.0.2.{number}:9427/insert/native" for number in (10, 20, 30))
HASH = {FIRST: "AAAA000000000001", SECOND: "BBBB000000000002", THIRD: "CCCC000000000003"}


def cursor_at(seconds, number=None):
    return f"s=0a;i={number or seconds:x};b=0b;m=1;t={int(seconds * 1_000_000):x};x=0c"


path_exists = os.path.exists


class WithFolders(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.queues = self.folder / "queues"
        self.queues.mkdir()
        (self.folder / "logs").mkdir()
        self.cursor_file = self.folder / "upload-state"
        patcher = mock.patch.multiple(
            logs, STATE_FILE=str(self.folder / "logs" / "state.json"), ENDED_FILE=str(self.folder / "logs" / "ended"),
            ROOM_FILE=str(self.folder / "logs" / "room"), QUEUE_FOLDER=str(self.queues), UPLOAD_STATE_FILE=str(self.cursor_file),
            UPLOAD_STATE_COPY=str(self.folder / "upload-copy"))
        patcher.start()
        self.addCleanup(patcher.stop)


class Queues(WithFolders):
    def fill(self, *urls):
        for position, url in enumerate(urls, 1):
            folder = self.queues / f"{position}_{HASH[url]}"
            folder.mkdir()
            (folder / "waits").write_text(url)

    def arrange(self, known, old, new):
        known = logs.name_queues(str(self.queues), known, old)
        logs.arrange_queues(str(self.queues), known, new)
        return known

    def places(self):
        return {name.name: (name / "waits").read_text() for name in self.queues.iterdir()}

    def test_the_same_order_changes_nothing(self):
        self.fill(FIRST, SECOND)
        before = self.places()
        known = self.arrange({}, [FIRST, SECOND], [FIRST, SECOND])
        self.assertEqual(self.places(), before)
        self.assertEqual(known, {HASH[FIRST]: FIRST, HASH[SECOND]: SECOND})

    def test_what_waits_follows_its_server(self):
        self.fill(FIRST, SECOND)
        self.arrange({}, [FIRST, SECOND], [SECOND, FIRST])
        self.assertEqual(self.places(), {f"1_{HASH[SECOND]}": SECOND, f"2_{HASH[FIRST]}": FIRST})

    def test_without_the_first_server(self):
        self.fill(FIRST, SECOND)
        known = self.arrange({}, [FIRST, SECOND], [SECOND, THIRD])
        # vlagent deletes the folder of the one that is gone.
        self.assertEqual(self.places(), {f"1_{HASH[FIRST]}": FIRST, f"1_{HASH[SECOND]}": SECOND})
        self.assertEqual(known, {HASH[FIRST]: FIRST, HASH[SECOND]: SECOND})

    def test_a_power_failure_between_the_two_steps(self):
        self.fill(FIRST, SECOND)
        known = {HASH[FIRST]: FIRST, HASH[SECOND]: SECOND}
        (self.queues / f"2_{HASH[SECOND]}").rename(self.queues / f"1_{HASH[SECOND]}.moving")
        self.arrange(known, [FIRST, SECOND], [SECOND, FIRST])
        self.assertEqual(self.places(), {f"1_{HASH[SECOND]}": SECOND, f"2_{HASH[FIRST]}": FIRST})

    def test_strange_folders_stay(self):
        (self.queues / "lost+found").mkdir()
        self.assertEqual(self.arrange({}, [], [FIRST]), {})
        self.assertTrue((self.queues / "lost+found").exists())

    def test_no_folder_yet(self):
        self.queues.rmdir()
        self.assertEqual(self.arrange({}, [], [FIRST]), {})


class Rewinding(WithFolders):
    def setUp(self):
        super().setUp()
        self.commands = []
        self.earlier = cursor_at(1_798_790_000)
        self.is_enabled = True
        patcher = mock.patch.object(logs, "run", self.run_command)
        patcher.start()
        self.addCleanup(patcher.stop)

    oldest = None

    def run_command(self, *arguments):
        self.commands.append(arguments)
        output, code = "", 0
        if arguments[0] == "journalctl" and self.earlier:
            output = f"__CURSOR={self.earlier}\nMESSAGE=__CURSOR=not this one\n"
        if arguments[1:2] == ("is-enabled",):
            code = 0 if self.is_enabled else 1
        return subprocess.CompletedProcess(arguments, code, output, "")

    def write_cursor(self, cursor):
        self.cursor_file.write_text(f"# This is private data. Do not parse.\nLAST_CURSOR={cursor}\n")

    def prepare(self):
        with mock.patch("builtins.print"):
            logs.prepare(1000, [FIRST])

    def end(self, result, code="exited"):
        with mock.patch.dict("os.environ", {"SERVICE_RESULT": result, "EXIT_CODE": code}):
            logs.ended()

    def test_the_first_start_rewinds_nothing(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.assertEqual(self.commands, [])

    def test_after_an_orderly_end_nothing_is_sent_again(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.end("success")
        self.prepare()
        self.assertEqual(self.commands, [])

    def test_after_a_crash_the_last_minute_is_sent_again(self):
        for result in ("exit-code", "signal", None):
            with self.subTest(result=result):
                self.commands.clear()
                logs.save_state({})
                self.write_cursor(cursor_at(1_798_790_100))
                self.prepare()
                if result:
                    self.end(result)
                self.prepare()
                self.assertEqual(logs.read_upload_cursor(), self.earlier)
                journal = next(command for command in self.commands if command[0] == "journalctl")
                self.assertIn("--until=@1798790040.000000", journal)
                self.assertEqual(self.commands[0][:2], ("systemctl", "stop"))
                self.assertEqual(self.commands[-1][:2], ("systemctl", "start"))

    def test_a_crash_while_a_server_is_away_goes_back_to_what_it_has_for_sure(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        long_ago = cursor_at(1_798_700_000)
        logs.save_state({**logs.read_state(), "delivered": {FIRST: long_ago}})
        self.prepare()
        self.assertEqual(logs.read_upload_cursor(), long_ago)

    def test_a_crash_before_anything_was_proven_goes_back_to_where_the_server_was_added(self):
        self.prepare()
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.assertIsNone(logs.read_upload_cursor())

    def test_crashes_in_a_row_do_not_go_back_further_and_further(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.prepare()
        self.earlier = cursor_at(1_798_789_000)
        self.prepare()
        self.assertEqual(logs.read_cursor_time(logs.read_upload_cursor()), 1_798_790_000)

    def test_a_journal_that_has_nothing_older_is_sent_from_its_beginning(self):
        self.earlier = None
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.prepare()
        self.assertIsNone(logs.read_upload_cursor())

    def test_lines_that_are_gone_when_it_goes_back_to_the_beginning(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        logs.save_state({**logs.read_state(), "delivered": {FIRST: cursor_at(1_798_700_000)}})
        self.earlier = None
        with mock.patch.object(logs, "find_oldest_entry", return_value=1_798_790_090):
            self.prepare()
        self.assertIsNone(logs.read_upload_cursor())
        self.assertIn("journal_gap_at", logs.read_state()["delivery"])

    def test_a_young_journal_has_no_gap(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.earlier = None
        with mock.patch.object(logs, "find_oldest_entry", return_value=1_798_790_090):
            self.prepare()
        self.assertNotIn("delivery", logs.read_state())

    def test_an_upload_that_is_off_stays_off(self):
        self.is_enabled = False
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.prepare()
        self.assertNotIn(("systemctl", "start", "--no-block", logs.UPLOAD_UNIT), self.commands)

    def test_a_damaged_state_or_a_journal_that_hangs_never_keeps_vlagent_from_starting(self):
        self.write_cursor(cursor_at(1_798_790_100))
        (self.folder / "logs" / "state.json").write_text("[")
        self.prepare()
        with mock.patch.object(logs, "run", side_effect=subprocess.TimeoutExpired("journalctl", 1)):
            self.prepare()
        self.assertEqual(logs.read_state()["urls"], [FIRST])
        self.assertTrue(logs.read_state()["delivery"]["journal_gap_at"])

    def prepare_for(self, *urls):
        with mock.patch("builtins.print"), mock.patch.object(logs, "find_oldest_entry", lambda: self.oldest):
            logs.prepare(1000, urls)

    def test_a_server_with_a_new_address_gets_everything_since_the_old_one(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare_for(FIRST, SECOND)
        long_ago = cursor_at(1_798_700_000)
        logs.save_state({**logs.read_state(), "delivered": {FIRST: long_ago, SECOND: None}})
        for oldest, is_lost in ((1_798_600_000, False), (1_798_750_000, True)):
            with self.subTest(is_lost=is_lost):
                before = logs.read_state()
                self.oldest = oldest
                self.end("success")
                self.prepare_for(THIRD, SECOND)
                self.assertEqual(logs.read_upload_cursor(), long_ago)
                self.assertEqual(logs.read_state()["delivered"], {THIRD: long_ago, SECOND: None})
                self.assertEqual("journal_gap_at" in logs.read_state().get("delivery", {}), is_lost)
                logs.save_state(before)
                self.write_cursor(cursor_at(1_798_790_100))

    def test_a_server_that_is_added_or_taken_away_sends_nothing_again(self):
        self.write_cursor(cursor_at(1_798_790_100))
        for urls in ((FIRST,), (FIRST, SECOND), (SECOND,)):
            self.prepare_for(*urls)
            self.end("success")
        self.assertEqual(self.commands, [])

    def test_a_stop_before_vlagent_had_started_still_sends_again_later(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        with mock.patch.dict("os.environ", {"SERVICE_RESULT": "success"}, clear=True):
            logs.ended()
        self.prepare()
        self.assertEqual(logs.read_upload_cursor(), self.earlier)

    def test_an_interruption_after_the_folders_got_their_places(self):
        for position, url in enumerate((FIRST, SECOND), 1):
            (self.queues / f"{position}_{HASH[url]}").mkdir()
        logs.save_state({"urls": [FIRST, SECOND]})
        with mock.patch.object(logs, "rewind_upload", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            logs.prepare(1000, [SECOND, FIRST])
        self.prepare_for(SECOND, FIRST)
        self.assertEqual({folder.name for folder in self.queues.iterdir()}, {f"1_{HASH[SECOND]}", f"2_{HASH[FIRST]}"})

    def test_vlagent_does_not_start_while_its_folders_cannot_be_put_in_order(self):
        for position, url in enumerate((FIRST, SECOND), 1):
            (self.queues / f"{position}_{HASH[url]}").mkdir()
        logs.save_state({"urls": [FIRST, SECOND]})
        with mock.patch.object(logs.os, "rename", side_effect=OSError), self.assertRaises(OSError):
            self.prepare_for(SECOND, FIRST)
        self.assertEqual(logs.read_state()["urls"], [FIRST, SECOND])

    def test_a_full_disk(self):
        self.write_cursor(cursor_at(1_798_790_100))
        self.prepare()
        self.end("success")
        full = mock.patch.object(logs.os, "fsync", side_effect=OSError(28, "No space left on device"))
        with full:
            self.prepare()
        # The state still says nothing of this start, and after a crash the last part is sent again all the same.
        self.prepare()
        self.assertEqual(logs.read_upload_cursor(), self.earlier)
        # With another list what waits could be deleted, so there it does not start.
        (self.queues / f"1_{HASH[FIRST]}").mkdir()
        with full, self.assertRaises(SystemExit):
            self.prepare_for(SECOND, FIRST)
        self.assertTrue((self.queues / f"1_{HASH[FIRST]}").exists())

    def test_the_earliest_place_after_the_clock_was_set_back(self):
        newer, older = cursor_at(1000, 20), cursor_at(2000, 10)
        self.assertEqual(logs.find_earliest([newer, older]), older)
        other_series = cursor_at(1500, 1).replace("s=0a", "s=0d")
        self.assertEqual(logs.find_earliest([cursor_at(2000, 10), other_series]), other_series)
        self.assertIsNone(logs.find_earliest([newer, None]))


METRICS = """# HELP x y
process_start_time_seconds 1000
vlagent_remotewrite_pending_data_bytes{path="/var/lib/vlagent/persistent-queue/1_AA", url="1:secret-url"} 0
vlagent_remotewrite_pending_data_bytes{path="/var/lib/vlagent/persistent-queue/2_BB", url="2:secret-url"} 4096
vm_persistentqueue_bytes_dropped_total{path="/var/lib/vlagent/persistent-queue/2_BB",name="2:secret-url"} %d
vlagent_remotewrite_packets_dropped_total{url="1:secret-url"} 2
vlagent_remotewrite_bytes_sent_total{url="1:secret-url"} 1e6
broken{ 3
strange NaN text
"""


class PlaceOfTheUpload(WithFolders):
    def setUp(self):
        super().setUp()
        self.copy = self.folder / "upload-copy"
        patcher = mock.patch.multiple(logs, has_hole=lambda *_: False, VLAGENT_START_SECONDS=0)
        patcher.start()
        self.addCleanup(patcher.stop)

    def check(self):
        with mock.patch("builtins.print"):
            logs.check()
        return "journal_gap_at" in logs.read_state().get("delivery", {})

    def test_it_is_back_after_a_start_of_the_machine(self):
        logs.write_place(str(self.cursor_file), cursor_at(1))
        logs.keep()
        logs.write_place(str(self.cursor_file), cursor_at(2))
        logs.keep()
        self.cursor_file.unlink()
        self.assertFalse(self.check())
        self.assertEqual(logs.read_place(str(self.cursor_file)), cursor_at(2))

    def test_it_belongs_to_the_owner_of_the_folder(self):
        folder = self.folder.stat()
        with mock.patch.object(logs.os, "fchown") as change_owner:
            logs.write_place(str(self.cursor_file), cursor_at(1))
        self.assertEqual(change_owner.call_args.args[1:], (folder.st_uid, folder.st_gid))
        self.assertEqual(self.cursor_file.stat().st_mode & 0o777, 0o600)

    def test_the_one_of_the_running_upload_counts(self):
        logs.write_place(str(self.copy), cursor_at(1))
        logs.write_place(str(self.cursor_file), cursor_at(2))
        self.check()
        self.assertEqual(logs.read_upload_cursor(), cursor_at(2))

    def test_without_any(self):
        logs.keep()
        self.assertFalse(self.check())
        self.assertFalse(self.cursor_file.exists() or self.copy.exists())

    def test_a_damaged_one_gives_way_to_the_copy_and_never_replaces_it(self):
        for damaged in (b"", b"\0" * 200, b"LAST_CURSOR=\n", b"LAST_CURSOR=s=0a;i=5\n"):
            with self.subTest(damaged=damaged):
                logs.write_place(str(self.copy), cursor_at(1))
                self.cursor_file.write_bytes(damaged)
                logs.keep()
                self.assertFalse(self.check())
                self.assertEqual([logs.read_place(str(path)) for path in (self.cursor_file, self.copy)], [cursor_at(1)] * 2)

    def test_two_damaged_ones_are_told_once(self):
        for path in (self.cursor_file, self.copy):
            path.write_bytes(b"\0")
        self.assertTrue(self.check())
        self.assertFalse(self.cursor_file.exists() or self.copy.exists())

    def test_a_write_that_fails_leaves_the_old_one(self):
        logs.write_place(str(self.copy), cursor_at(1))
        with mock.patch.object(logs.os, "fsync", side_effect=OSError(28, "No space left on device")):
            with self.assertRaises(OSError):
                logs.write_place(str(self.copy), cursor_at(2))
            self.assertEqual(logs.read_place(str(self.copy)), cursor_at(1))
            logs.write_copy(cursor_at(3))
        self.assertEqual(logs.read_place(str(self.copy)), cursor_at(3))

    def test_links_lead_nowhere(self):
        target = self.folder / "target"
        logs.write_place(str(self.copy), cursor_at(1))
        for name in (self.cursor_file, pathlib.Path(f"{self.cursor_file}.new")):
            name.symlink_to(target)
        self.check()
        self.assertFalse(target.exists())
        self.assertFalse(self.cursor_file.is_symlink())
        target.write_text(logs.describe_place(cursor_at(9)))
        self.cursor_file.unlink()
        self.cursor_file.symlink_to(target)
        self.assertIsNone(logs.read_place(str(self.cursor_file)))


class Holes(WithFolders):
    def check(self, *numbers, series="0a", at=7):
        self.cursor_file.write_text(f"LAST_CURSOR={cursor_at(1000, at)}\n")
        (self.folder / "http.sock").touch()
        entries = "".join(f"__CURSOR={cursor_at(1000, number).replace('s=0a', f's={series}')}\n_BOOT_ID=x\n\n" for number in numbers)
        process = mock.MagicMock(stdout=io.StringIO(entries))
        process.__enter__.return_value = process
        with mock.patch.multiple(logs, VLAGENT_SOCKET=str(self.folder / "http.sock")), mock.patch.object(logs.subprocess, "Popen", return_value=process):
            logs.check()
        return "delivery" in logs.read_state()

    def test_a_journal_that_has_everything(self):
        self.assertFalse(self.check())
        self.assertFalse(self.check(8, 9, 10))

    def test_lines_that_are_gone_right_after_the_place(self):
        self.assertTrue(self.check(9, 10))

    def test_lines_that_are_gone_later_because_only_one_user_wrote_them(self):
        self.assertTrue(self.check(8, 9, 20, 21))

    def test_a_new_journal_begins_with_any_number(self):
        self.assertFalse(self.check(500, 501, series="0b"))

    def test_without_a_place(self):
        with mock.patch.object(logs.subprocess, "Popen", side_effect=AssertionError):
            logs.check()

    def test_it_looks_also_when_vlagent_does_not_come(self):
        with mock.patch.object(logs, "VLAGENT_START_SECONDS", 0), mock.patch.object(logs.os.path, "exists", lambda path: path != logs.VLAGENT_SOCKET and path_exists(path)):
            self.assertTrue(self.check(9))


class Journal(unittest.TestCase):
    """With a program in the place of journalctl."""

    def read(self, script):
        popen = subprocess.Popen
        with mock.patch.object(logs, "find_cursor_before", return_value=None), \
                mock.patch.object(logs.subprocess, "Popen", lambda _, **rest: popen(["sh", "-c", script], **rest)):
            return b"".join(logs.read_journal(cursor_at(1000), 2000))

    def test_all_of_it(self):
        self.assertEqual(self.read("printf 'MESSAGE=a\n\n'"), b"MESSAGE=a\n\n")

    def test_one_that_fails_does_not_count_as_sent(self):
        with self.assertRaises(OSError):
            self.read("printf 'MESSAGE=a'; exit 1")


class Looking(WithFolders):
    def setUp(self):
        super().setUp()
        logs.save_state({"urls": [FIRST, SECOND], "buffer_bytes": 1000})

    ahead = 0

    def look(self, metrics, now=10_000, oldest=None, suppressed="", sends_again=False):
        answer = subprocess.CompletedProcess([], 0, suppressed, "")
        ask = mock.Mock(side_effect=metrics) if isinstance(metrics, Exception) else lambda: logs.read_metrics(metrics)
        with mock.patch.multiple(logs, ask_vlagent=ask, find_oldest_entry=lambda: oldest, run=lambda *_: answer, ask_clock=lambda _: self.ahead), \
                mock.patch.object(logs.time, "time", return_value=now), \
                mock.patch.object(logs.time, "monotonic", return_value=now), mock.patch("builtins.print"):
            logs.look(sends_again)
        return logs.read_state()["delivery"]

    def test_what_an_overflow_lost_is_added_up_over_restarts(self):
        first, second = self.look(METRICS % 500)["servers"]
        self.assertEqual((second["overflow_bytes"], second["overflow_bytes_at"]), (500, "1970-01-01T02:46:40Z"))
        self.assertEqual((first.get("overflow_bytes"), first["refused_blocks"]), (None, 2))
        self.assertEqual(self.look(METRICS % 500, now=11_000)["servers"][1]["overflow_bytes_at"], "1970-01-01T02:46:40Z")
        self.assertEqual(self.look(METRICS % 700)["servers"][1]["overflow_bytes"], 700)
        # vlagent counts from 0 again.
        restarted = (METRICS % 40).replace("seconds 1000", "seconds 9000")
        self.assertEqual(self.look(restarted)["servers"][1]["overflow_bytes"], 740)

    def test_since_when_a_server_is_behind(self):
        self.look(METRICS % 0)
        first, second = self.look(METRICS % 0, now=20_000)["servers"]
        self.assertEqual((first["behind_since"], second["behind_since"]), (None, "1970-01-01T02:46:40Z"))
        self.assertIsNone(self.look((METRICS % 0).replace("4096", "0"))["servers"][1]["behind_since"])

    def test_what_a_server_has_for_sure(self):
        def look(now, cursor, metrics):
            self.cursor_file.write_text(f"LAST_CURSOR={cursor_at(cursor)}\n")
            self.look(metrics, now=now)
            delivered = logs.read_state()["delivered"]
            return [round(logs.read_cursor_time(delivered[url])) for url in (FIRST, SECOND)]

        idle = (METRICS % 0).replace("4096", "0")
        # A block that is being sent again and again is in no number of what waits.
        stuck = idle + 'vlagent_remotewrite_retries_count_total{url="2:secret-url"} %d\n'
        logs.save_state({**logs.read_state(), "delivered": {url: cursor_at(1) for url in (FIRST, SECOND)}})
        self.assertEqual(look(10_000, 100, idle), [1, 1])
        self.assertEqual(look(10_050, 150, idle), [1, 1])
        self.assertEqual(look(10_300, 200, idle), [100, 100])
        self.assertEqual(look(10_600, 300, stuck % 4), [200, 100])
        self.assertEqual(look(10_900, 400, stuck % 9), [300, 100])
        self.assertEqual(look(11_200, 500, (METRICS % 0) + 'vlagent_remotewrite_retries_count_total{url="2:secret-url"} 9\n'), [400, 100])
        # After a start it needs two looks again.
        restarted = idle.replace("seconds 1000", "seconds 11250")
        self.assertEqual(look(11_500, 600, restarted), [400, 100])
        self.assertEqual(look(11_800, 700, restarted), [600, 600])

    def test_a_checkpoint_of_another_version_is_left_out(self):
        for checkpoint in ({"at": 1, "cursor": cursor_at(1), "tries": {}}, {"started": 1000}, {}):
            with self.subTest(checkpoint=checkpoint):
                logs.save_state({**logs.read_state(), "checkpoint": checkpoint})
                self.look(METRICS % 0)
                self.assertEqual(logs.read_state()["checkpoint"]["started"], 1000)

    def test_a_disk_that_was_full_is_told_once_there_is_room(self):
        self.assertIsNone(self.look(METRICS % 0)["journal_gap_at"])
        self.assertIsNone(self.look(METRICS % 0, now=10_500)["journal_gap_at"])
        with mock.patch.object(logs.os, "fsync", side_effect=OSError(28, "No space left on device")), self.assertRaises(logs.StateNotSaved):
            self.look(METRICS % 0, now=11_000)
        told = self.look(METRICS % 0, now=12_000)["journal_gap_at"]
        self.assertEqual(told, "1970-01-01T03:20:00Z")
        self.assertEqual(self.look(METRICS % 0, now=13_000)["journal_gap_at"], told)

    def test_a_journal_in_memory_goes_back_to_a_disk_with_space(self):
        memory = self.folder / "system.journal"
        for exists, free_megabytes, calls in ((False, 1000, 0), (True, 1000, 1), (True, 100, 0)):
            if exists:
                memory.touch()
            disk = mock.Mock(f_bavail=free_megabytes, f_frsize=1024 * 1024)
            with self.subTest(exists=exists, free=free_megabytes), mock.patch.object(logs, "run") as run, mock.patch.object(logs.os, "statvfs", return_value=disk), \
                    mock.patch.multiple(logs, JOURNAL_IN_MEMORY=str(memory), JOURNAL_ON_DISK=str(self.folder)):
                logs.bring_journal_back()
                self.assertEqual(run.call_count, calls)

    def test_how_much_a_day_makes(self):
        soon_after_a_start = (METRICS % 0).replace("seconds 1000", "seconds 86000")
        self.assertNotIn("bytes_per_day", self.look(soon_after_a_start, now=86_400)["servers"][0])
        self.assertEqual(self.look(METRICS % 0, now=1000 + 86_400)["servers"][0]["bytes_per_day"], 1_000_000)
        self.assertEqual(self.look(soon_after_a_start, now=86_400)["servers"][0]["bytes_per_day"], 1_000_000)

    def test_an_answer_that_does_not_come_keeps_what_is_known(self):
        self.look(METRICS % 500)
        delivery = self.look(OSError("refused"), now=20_000)
        self.assertEqual(delivery["servers"][1]["overflow_bytes"], 500)
        self.assertEqual((delivery["answered_at"], delivery["looked_at"]), ("1970-01-01T02:46:40Z", "1970-01-01T05:33:20Z"))

    def test_a_journal_that_lost_lines_before_they_were_sent(self):
        self.cursor_file.write_text(f"LAST_CURSOR={cursor_at(5000)}\n")
        self.assertIsNone(self.look(METRICS % 0, oldest=4000)["journal_gap_at"])
        self.assertEqual(self.look(METRICS % 0, oldest=6000)["journal_gap_at"], "1970-01-01T02:46:40Z")

    def test_a_clock_that_is_wrong(self):
        self.assertNotIn("clock_wrong_at", self.look(METRICS % 0))
        self.ahead = 3 * logs.SECONDS_PER_DAY
        found = self.look(METRICS % 0, now=10_000 + self.ahead)
        self.assertEqual((found["clock_ahead_seconds"], found["clock_wrong_at"]), (259_200, "1970-01-01T02:46:40Z"))
        self.ahead = 0
        self.assertEqual(self.look(METRICS % 0, now=20_000)["clock_wrong_at"], "1970-01-01T02:46:40Z")
        # One log server with a wrong clock says nothing about this machine.
        answers = iter((90_000, 2))
        delivery = {"servers": [{"url": "one"}, {"url": "other"}]}
        with mock.patch.object(logs, "ask_clock", lambda _: next(answers)):
            logs.look_at_clock(delivery, 1)
        self.assertNotIn("clock_wrong_at", delivery)

    def test_what_a_server_got_right_before_it_was_away_is_sent_again(self):
        sent = []

        class Connection:
            def __init__(self, _timeout):
                pass

            def request(self, _method, path, body, **_rest):
                sent.append((path, body))

            def getresponse(self):
                return mock.Mock(status=200)

            def close(self):
                pass

        idle = (METRICS % 0).replace("4096", "0")
        away = (METRICS % 0) + 'vlagent_remotewrite_retries_count_total{url="2:secret-url"} 4\n'
        back = away.replace("4096", "0")

        def look(now, cursor, metrics):
            self.cursor_file.write_text(f"LAST_CURSOR={cursor_at(cursor)}\n")
            self.look(metrics, now=now, sends_again=True)
            return logs.read_state()["unsure"]

        with mock.patch.multiple(logs, VlagentConnection=Connection, read_journal=lambda start, until: (start, until)):
            self.assertEqual(look(10_000, 9_990, idle), {})
            part = {"from": cursor_at(9_990), "until": 10_300, "accepted": 0}
            self.assertEqual(look(10_300, 10_290, away), {SECOND: part})
            self.assertEqual(look(10_600, 10_590, away), {SECOND: part})
            self.assertEqual(sent, [])
            self.assertEqual(look(10_900, 10_890, back), {SECOND: {**part, "sent_to": 1000}})
            self.assertEqual(sent, [(logs.JOURNAL_PATH, (cursor_at(9_990), 10_300))])
            # vlagent had it only in its memory, and started again.
            restarted = idle.replace("seconds 1000", "seconds 11000")
            self.assertEqual(look(11_200, 11_190, restarted), {SECOND: {**part, "sent_to": 11_000}})
            self.assertEqual(len(sent), 2)
            self.assertEqual(look(11_500, 11_490, restarted), {})
            self.assertEqual(len(sent), 2)

            # Back for a moment between two looks, and away again.
            counted = restarted + 'vlagent_remotewrite_retries_count_total{url="2:secret-url"} %d\n' + \
                'vlagent_remotewrite_requests_total{url="2:secret-url", status_code="2XX"} %d\n'
            self.assertEqual(look(11_800, 11_790, counted % (1, 5))[SECOND]["until"], 11_800)
            self.assertEqual(look(12_100, 12_090, counted % (2, 9))[SECOND]["until"], 12_100)

    def test_a_journal_that_could_not_be_read_is_sent_later(self):
        unsure = {SECOND: {"from": cursor_at(9_990), "until": 10_300, "accepted": 0}}
        logs.save_state({**logs.read_state(), "unsure": unsure})
        with mock.patch.object(logs, "send_again", side_effect=subprocess.TimeoutExpired("journalctl", 1)):
            self.look(METRICS % 0, sends_again=True)
        self.assertIn(SECOND, logs.read_state()["unsure"])

    def test_two_looks_wait_for_each_other(self):
        seen = []

        def look_alone(_sends_again):
            with open(logs.STATE_FILE + ".look", "w") as lock, self.assertRaises(BlockingIOError):
                logs.fcntl.flock(lock, logs.fcntl.LOCK_EX | logs.fcntl.LOCK_NB)
            seen.append(True)

        with mock.patch.object(logs, "look_alone", look_alone):
            logs.look()
        self.assertEqual(seen, [True])

    def test_lines_that_the_journal_refused(self):
        lines = [{"N_DROPPED": "12", "MESSAGE": "Suppressed 12 messages from docker.service"}, {"N_DROPPED": "x"}, [1], {"N_DROPPED": None}]
        delivery = self.look(METRICS % 0, suppressed="\n".join([*map(json.dumps, lines), "{"]))
        self.assertEqual((delivery["suppressed_lines"], delivery["suppressed_from"]), (12, "docker.service"))

    def test_a_start_with_another_list_during_the_look_is_not_undone(self):
        def ask():
            changed = {"urls": [THIRD], "delivered": {THIRD: cursor_at(1)}, "delivery": {"journal_gap_at": "2026-01-01T00:00:00Z"}}
            logs.save_state({**logs.read_state(), **changed})
            return {}, {}

        with mock.patch.multiple(logs, ask_vlagent=ask, ask_clock=lambda _: 0, find_oldest_entry=lambda: None, run=lambda *_: subprocess.CompletedProcess([], 0, "", "")), \
                mock.patch("builtins.print"):
            logs.look()
        state = logs.read_state()
        self.assertEqual((state["urls"], state["delivered"]), ([THIRD], {THIRD: cursor_at(1)}))
        self.assertEqual(state["delivery"]["journal_gap_at"], "2026-01-01T00:00:00Z")

    def test_lines_are_counted_later_when_the_journal_could_not_be_read(self):
        logs.save_state({**logs.read_state(), "counted_until": 500})
        with mock.patch.multiple(logs, ask_vlagent=lambda: ({}, {}), ask_clock=lambda _: 0, find_oldest_entry=lambda: None,
                                 run=lambda *_: subprocess.CompletedProcess([], 1, "", "")), mock.patch("builtins.print"):
            logs.look()
        self.assertEqual(logs.read_state()["counted_until"], 500)


if __name__ == "__main__":
    unittest.main()
