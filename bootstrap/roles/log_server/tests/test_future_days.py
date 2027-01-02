"""Lines with a time in the future, which must never make a log server refuse the lines of today.

    python3 -m unittest discover bootstrap/roles/log_server/tests

`RealStore` needs VictoriaLogs in the version of `vars/main.yml`, and takes about a minute:

    FLEET_VICTORIA_LOGS=<path of victoria-logs-prod> python3 -m unittest discover bootstrap/roles/log_server/tests
"""
import contextlib
import datetime
import importlib.util
import io
import json
import os
import pathlib
import re
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.parse
import urllib.request
from importlib.machinery import SourceFileLoader
from unittest import mock

ROLE = pathlib.Path(__file__).resolve().parent.parent
sys.dont_write_bytecode = True
loader = SourceFileLoader("fleet_log_days", str(ROLE / "files" / "fleet-log-days"))
days = importlib.util.module_from_spec(importlib.util.spec_from_loader(loader.name, loader))
loader.exec_module(days)

UNIT = (ROLE / "templates" / "fleet-log-store.service.j2").read_text()
REAL_STORE = os.environ.get("FLEET_VICTORIA_LOGS", "")
TODAY = datetime.date(2026, 12, 31)


class Healing(unittest.TestCase):
    def run_with(self, names, clock="yes"):
        with tempfile.TemporaryDirectory() as folder:
            for name in names:
                (pathlib.Path(folder) / name).mkdir()
            asked = []

            def run(command, **_):
                asked.append(command[:2])
                return subprocess.CompletedProcess(command, 0, stdout=f"{clock}\n")

            output = io.StringIO()
            with mock.patch.object(days, "PARTITIONS", folder), mock.patch.object(days.subprocess, "run", run), \
                 contextlib.redirect_stdout(output):
                try:
                    days.main(TODAY)
                except SystemExit as error:
                    return asked, str(error)
            return asked, output.getvalue()

    def test_tomorrow_is_normal_and_changes_nothing(self):
        self.assertEqual(self.run_with(["20261230", "20261231", "20270101", ".DS_Store", "99999999.tmp"]), ([], ""))

    def test_a_later_day_restarts_the_store_and_is_named(self):
        asked, text = self.run_with(["20261231", "20270101", "20270102"])
        self.assertEqual(asked[-1], ["systemctl", "try-restart"])
        self.assertIn("20270102", text)
        self.assertNotIn("20270101", text)

    def test_a_clock_that_nothing_keeps_right_deletes_no_logs(self):
        asked, text = self.run_with(["20270102"], clock="no")
        self.assertNotIn(["systemctl", "try-restart"], asked)
        self.assertIn("nothing was changed", text)


class Settings(unittest.TestCase):
    def test_only_tomorrow_is_taken_from_the_future(self):
        self.assertEqual(re.findall(r"-futureRetention=(\S+)", UNIT), ["1d"])

    def test_syslog_gets_the_time_of_its_arrival(self):
        unit = (ROLE / "templates" / "fleet-log-syslog.service.j2").read_text()
        self.assertRegex(unit, r"-syslog\.useLocalTimestamp\.tcp \\")


@unittest.skipUnless(REAL_STORE, "FLEET_VICTORIA_LOGS is not set")
class RealStore(unittest.TestCase):
    limit_bytes = 10_000_000
    # It looks at the limit every 10 seconds, and a little more.
    look_seconds = 25

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        with socket.socket() as free:
            free.bind(("127.0.0.1", 0))
            self.address = f"http://127.0.0.1:{free.getsockname()[1]}"

    def start(self, future):
        store = subprocess.Popen(
            [REAL_STORE, f"-storageDataPath={self.folder}/data", "-retentionPeriod=30d", f"-futureRetention={future}",
             f"-retention.maxDiskSpaceUsageBytes={self.limit_bytes}", f"-httpListenAddr={self.address.removeprefix('http://')}"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(store.wait)
        self.addCleanup(store.terminate)
        for _ in range(100):
            with contextlib.suppress(OSError):
                urllib.request.urlopen(f"{self.address}/health", timeout=5).close()
                return store
            time.sleep(0.1)
        return self.fail("VictoriaLogs did not start")

    def send(self, name, days_ahead, lines, size=0):
        """Days ahead begin at midnight, so that they are the same days at any time."""
        moment = datetime.datetime.now(datetime.timezone.utc)
        if days_ahead:
            moment = moment.replace(hour=0, minute=0, second=0) + datetime.timedelta(days=days_ahead)
        for _ in range(0, lines, 100):
            rows = [{"_time": moment.isoformat(), "_msg": f"{name} {os.urandom(size).hex()}", "host": "marble"} for _ in range(100)]
            body = "\n".join(map(json.dumps, rows)).encode()
            urllib.request.urlopen(f"{self.address}/insert/jsonline?_stream_fields=host", body, timeout=30).close()

    def count(self, name):
        time.sleep(3)
        question = urllib.parse.urlencode({"query": f'_time:60d offset -30d _msg:"{name}" | stats count() lines'})
        with urllib.request.urlopen(f"{self.address}/select/logsql/query?{question}", timeout=30) as answer:
            return int(json.load(answer)["lines"])

    def list_days(self):
        return sorted(path.name for path in (self.folder / "data" / "partitions").iterdir())

    def flood(self):
        """More than the limit, on each of the two days after today."""
        self.send("before", 0, 100)
        for days_ahead in (1, 2):
            self.send("flood", days_ahead, 10_000, size=1000)
        time.sleep(self.look_seconds)
        self.send("current", 0, 300)

    def test_lines_from_the_future_do_not_stop_those_of_today(self):
        self.start(re.findall(r"-futureRetention=(\S+)", UNIT)[0])
        self.flood()
        self.assertEqual((self.count("before"), self.count("current")), (100, 300))

    def test_the_default_of_the_store_refuses_today_and_a_start_with_the_setting_repairs_it(self):
        store = self.start("2d")
        self.flood()
        self.assertEqual(self.count("current"), 0)
        store.terminate()
        store.wait()
        self.start("1d")
        tomorrow = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=1)).strftime("%Y%m%d")
        self.assertLessEqual(self.list_days()[-1], tomorrow)
        self.send("repaired", 0, 300)
        time.sleep(self.look_seconds)
        self.send("later", 0, 300)
        self.assertEqual((self.count("repaired"), self.count("later")), (300, 300))


if __name__ == "__main__":
    unittest.main()
