"""Tests for fleet-benchmark. Run: python3 -m unittest discover bootstrap/roles/benchmark/tests"""

import importlib.machinery
import importlib.util
import json
import os
import pathlib
import sys
import tempfile
import time
import unittest
from unittest import mock

TESTS = pathlib.Path(__file__).parent

sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("fleet_benchmark", str(TESTS.parent / "files" / "fleet-benchmark"))
benchmark = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_benchmark", loader))
loader.exec_module(benchmark)

QUIET = (1000, 10, 0)
IPERF_END = """[SUM]   0.00-1.00   sec  40.4 MBytes  337915 Kbits/sec    4
[SUM]   0.00-10.00  sec  1.09 GBytes  940000 Kbits/sec    4             sender
[SUM]   0.00-10.04  sec  1.08 GBytes  931234 Kbits/sec                  receiver

iperf Done.
"""
IPERF_STOPPED = """[SUM]   0.00-1.00   sec  40.4 MBytes  300000 Kbits/sec    4
[SUM]   1.00-2.00   sec   112 MBytes  900000 Kbits/sec    0
[SUM]   2.00-3.00   sec   112 MBytes  920000 Kbits/sec    0
[SUM]   3.00-3.20   sec     1 MBytes    1000 Kbits/sec    0
iperf3: interrupt - the client has terminated
"""


class ReadsOutput(unittest.TestCase):
    def test_speed_of_openssl(self):
        text = "type             16384 bytes\nsha256          406812.37k\n"
        self.assertEqual(benchmark.read_hash_speed(text), 406.8)
        self.assertEqual(benchmark.read_hash_speed("evp             400000.00k\n"), 400)
        self.assertIsNone(benchmark.read_hash_speed("sha256: unknown"))
        self.assertIsNone(benchmark.read_hash_speed(None))

    def test_fio(self):
        side = {"bw": 196500, "iops": 49127.4}
        job = benchmark.read_fio("fio: a note\n" + json.dumps({"jobs": [{"read": side, "write": side}]}))
        self.assertEqual(benchmark.read_mixed(job)["readOperations"], 49127)
        self.assertEqual(benchmark.read_mixed(job)["readMegabytes"], 201.22)
        for broken in (None, "", "{", "{}", '{"jobs": []}'):
            self.assertIsNone(benchmark.read_mixed(benchmark.read_fio(broken)))

    def test_response_time_in_milliseconds(self):
        job = {"read": {"clat_ns": {"percentile": {"50.000000": 75264, "99.000000": 134144}}}}
        self.assertEqual(benchmark.read_latency(job), {"half": 0.0753, "most": 0.1341})
        self.assertIsNone(benchmark.read_latency({"read": {}}))

    def test_iperf_counts_what_arrived(self):
        self.assertEqual(benchmark.read_network_speed(IPERF_END, False), {"speed": 931.2, "seconds": 10.0})

    def test_iperf_that_was_stopped_leaves_out_the_slow_start_and_the_part_at_the_end(self):
        self.assertEqual(benchmark.read_network_speed(IPERF_STOPPED, True), {"speed": 910.0, "seconds": 2})

    def test_a_busy_server_is_no_low_speed(self):
        busy = "iperf3: error - the server is busy running a test. try again later\n"
        self.assertIsNone(benchmark.read_network_speed(busy, False))
        self.assertIsNone(benchmark.read_network_speed(IPERF_STOPPED, False))
        self.assertIsNone(benchmark.read_network_speed("", True))


class CountsTraffic(unittest.TestCase):
    ROUTES = "Iface\tDestination\tGateway\neth0\t00000000\t0101010A\neth0\t0000000A\t00000000\n"
    COUNTERS = (
        "Inter-|   Receive\n face |bytes\n"
        "    lo: 900 1 0 0 0 0 0 0 900 1 0 0 0 0 0 0\n"
        "  eth0: 100 1 0 0 0 0 0 0 20 1 0 0 0 0 0 0\n"
        "docker0: 5000 1 0 0 0 0 0 0 5000 1 0 0 0 0 0 0\n"
    )

    def test_only_the_way_to_the_internet_in_and_out(self):
        interfaces, is_ipv4 = benchmark.find_interfaces(self.ROUTES, "")
        self.assertEqual((interfaces, is_ipv4), ({"eth0"}, True))
        self.assertEqual(benchmark.count_bytes(interfaces, self.COUNTERS), 120)

    def test_an_interface_that_is_gone(self):
        with self.assertRaises(benchmark.CountersLost):
            benchmark.count_bytes({"eth0", "eth1"}, self.COUNTERS)

    def test_a_machine_with_only_ipv6(self):
        zero = "0" * 32
        route = f"{zero} 00 {zero} 00 {zero} 00000400 00000001 00000000 00000003 eth0\n"
        loopback = f"{zero} 00 {zero} 00 {zero} ffffffff 00000001 00000000 00200200 lo\n"
        self.assertEqual(benchmark.find_interfaces("Iface\n", route + loopback), ({"eth0"}, False))


class FakeNetwork(benchmark.Network):
    """Every second of a test moves the same number of bytes, and a try that is refused moves a few."""

    def __init__(self, limit, rate, refusals=0):
        places = [{"name": name, "host": f"{name}.example.dev", "firstPort": 1, "lastPort": 2} for name in "abc"]
        self.plan = {"limitBytes": limit, "places": places}
        self.say = lambda line: None
        self.interfaces, self.is_ipv4, self.family = {"eth0"}, True, "-4"
        self.total, self.rate, self.refusals, self.start, self.last = 0, rate, refusals, 0, 0
        self.last_start = time.monotonic() + 800
        self.tests, self.ports = [], []
        self.restarts_after = None

    def count(self):
        return self.total

    def transfer(self, place, port, is_inward, seconds, most):
        self.ports.append(port)
        if self.refusals:
            self.refusals -= 1
            self.total += 1000
            return None
        self.total = min(self.total + self.rate * seconds, max(int(most), self.total))
        self.tests.append(seconds)
        if self.restarts_after == len(self.tests):
            self.total = 0
        return {"speed": 1.0, "seconds": seconds}


class KeepsTheLimit(unittest.TestCase):
    def measure(self, network):
        with mock.patch.object(benchmark.time, "sleep"), mock.patch.object(benchmark, "run", return_value=None):
            return network.measure()

    def test_at_any_speed(self):
        for rate in (1_000_000, 125_000_000, 1_250_000_000, 50_000_000_000):
            for refusals in (0, 1, 7):
                network = FakeNetwork(5_000_000_000, rate, refusals)
                found = self.measure(network)
                self.assertLessEqual(found["usedBytes"], 5_000_000_000, (rate, refusals))
                self.assertLessEqual(max(network.tests), 10)

    def test_it_stops_when_a_counter_begins_again(self):
        network = FakeNetwork(10_000_000_000, 125_000_000)
        network.restarts_after = 3
        found = self.measure(network)
        self.assertEqual(len(network.tests), 3)
        self.assertIn("could not count", found["problem"])
        self.assertGreaterEqual(found["usedBytes"], 0)

    def test_it_stops_when_the_traffic_takes_another_way(self):
        routes = [({"eth0"}, True), ({"eth0"}, True), ({"eth1"}, True)]
        with mock.patch.object(benchmark, "find_interfaces", side_effect=routes), mock.patch.object(
            benchmark, "count_bytes", return_value=5
        ):
            network = benchmark.Network({"limitBytes": 1, "places": []}, print, 0)
            with self.assertRaises(benchmark.CountersLost):
                network.used()

    def test_no_test_begins_when_the_time_is_over(self):
        network = FakeNetwork(10_000_000_000, 1)
        network.last_start = time.monotonic() - 1
        self.assertEqual((self.measure(network)["places"], network.tests), ([], []))

    def test_another_port_after_a_refusal_and_the_same_for_both_tests(self):
        network = FakeNetwork(10_000_000_000, 1, refusals=1)
        found = self.measure(network)
        self.assertEqual(len(set(network.ports[:2])), 2)
        self.assertEqual(network.ports[1], network.ports[2])
        self.assertEqual(found["places"][0]["out"]["port"], network.ports[2])

    def test_the_first_second_counts_when_the_rest_gives_nothing(self):
        for rest in (None, benchmark.LimitReached()):
            network = FakeNetwork(10_000_000_000, 1)
            first = {"speed": 5.0, "seconds": 1}
            with mock.patch.object(network, "transfer", side_effect=[first, rest] * 6):
                self.assertEqual(self.measure(network)["places"][0]["out"]["speed"], 5.0)

    def test_a_slow_connection_gets_the_whole_time(self):
        network = FakeNetwork(10_000_000_000, 10_000_000)
        self.assertEqual(self.measure(network)["places"][0]["out"]["seconds"], 10)

    def test_servers_that_refuse_are_unavailable(self):
        found = self.measure(FakeNetwork(10_000_000_000, 1, refusals=1000))
        self.assertEqual([place["out"] for place in found["places"]], [None, None, None])

    def test_a_limit_that_is_too_small_is_tried_once(self):
        network = FakeNetwork(10, 1)
        with mock.patch.object(network, "transfer", side_effect=benchmark.LimitReached) as transfer:
            found = self.measure(network)
        self.assertEqual(transfer.call_count, 6)
        self.assertIsNone(found["places"][0]["in"])

    def test_a_program_that_runs_too_fast_is_killed(self):
        network = FakeNetwork(1000, 0)
        network.used = iter([0, 100, 400, 2000, 2000]).__next__
        with tempfile.TemporaryDirectory() as folder:
            program = pathlib.Path(folder, "iperf3")
            program.write_text("#!/bin/sh\nexec sleep 30\n")
            program.chmod(0o755)
            began = time.monotonic()
            with mock.patch.dict(benchmark.ENVIRONMENT, PATH=f"{folder}:/usr/bin:/bin"), mock.patch.dict(
                os.environ, PATH=f"{folder}:/usr/bin:/bin"
            ), self.assertRaises(benchmark.LimitReached):
                benchmark.Network.transfer(network, network.plan["places"][0], 5201, False, 10, 1000)
            self.assertLess(time.monotonic() - began, 5)


class SkipsForAReason(unittest.TestCase):
    def test_programs(self):
        find = benchmark.find_running_program
        self.assertIn("backup", find([("restic", ["restic", "backup", "/"])]))
        self.assertIn("backup", find([("proxmox-backup-", ["proxmox-backup-client", "backup"])]))
        self.assertIsNone(find([("rsync", ["/usr/bin/rsync", "--daemon", "--no-detach"]), ("rclone", ["rclone", "mount"])]))
        self.assertIn("backup", find([("task UPID:node", ["task UPID:node:0001:0002:0003:vzdump:100:root@pam:"])]))
        self.assertIsNone(find([("proxmox-backup-", ["/usr/lib/x86_64-linux-gnu/proxmox-backup/proxmox-backup-proxy"])]))
        self.assertIn("test", find([("fio", ["fio"])]))
        self.assertIsNone(find([("bash", ["bash"])]))

    def test_raid(self):
        healthy = "md0 : active raid1 sdb1[1] sda1[0]\n      1000 blocks [2/2] [UU]\n"
        self.assertIsNone(benchmark.find_raid_problem(healthy))
        self.assertIn("missing", benchmark.find_raid_problem(healthy.replace("[UU]", "[U_]")))
        self.assertIn("rebuilt", benchmark.find_raid_problem(healthy + "  [==>..]  recovery = 12.6% (1/2) finish=1min\n"))
        self.assertIn("checked", benchmark.find_raid_problem(healthy + "  [==>..]  check = 12.6% (1/2) finish=1min\n"))

    def test_pools(self):
        def find(status):
            with mock.patch.object(benchmark.shutil, "which", return_value="/sbin/zpool"), mock.patch.object(
                benchmark, "run", return_value=status
            ):
                return benchmark.find_pool_problem()

        self.assertIsNone(find("  pool: rpool\n state: ONLINE\n  scan: scrub repaired 0B\n"))
        self.assertIn("problem", find("  pool: rpool\n state: DEGRADED\n"))
        self.assertIn("rebuilt", find("  pool: rpool\n state: ONLINE\n  scan: resilver in progress since Mon\n"))
        self.assertIsNotNone(find(None))

    def test_space(self):
        gigabyte = 1024**3

        def find(free, size):
            space = mock.Mock(f_frsize=1, f_bavail=free * gigabyte, f_bfree=free * gigabyte, f_blocks=size * gigabyte)
            with mock.patch.object(benchmark.os, "statvfs", return_value=space):
                return benchmark.find_space_problem("/")

        self.assertIsNone(find(6, 20))
        self.assertIn("needs 5 GB", find(4, 10))
        self.assertIn("needs 20%", find(19, 100))

    def test_load(self):
        def find(after, load):
            with mock.patch.object(benchmark, "read_cpu_times", side_effect=[(0, 0, 0), after]), mock.patch.object(
                benchmark.time, "sleep"
            ), mock.patch.object(benchmark.os, "getloadavg", return_value=(load, 0, 0)), mock.patch.object(
                benchmark.os, "cpu_count", return_value=4
            ):
                return benchmark.find_load_problem()

        self.assertEqual(benchmark.percent_between((0, 0, 5), (1000, 0, 4), 2), 0)
        self.assertIsNone(find(QUIET, 0.2))
        self.assertIn("busy", find((1000, 900, 0), 0.2))
        self.assertIn("busy", find(QUIET, 3))


class LeavesNothing(unittest.TestCase):
    def test_a_filesystem_that_wants_a_name(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(benchmark, "DATA_FOLDER", folder):
            pathlib.Path(folder, benchmark.DATA_NAME).touch()
            os.close(benchmark.make_file_without_name())
            self.assertEqual(os.listdir(folder), [])

    def test_the_test_file_has_no_name(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(
            benchmark, "DATA_FOLDER", folder
        ), mock.patch.object(benchmark, "FILE_BYTES", 3 * benchmark.WRITE_BYTES):
            file = benchmark.make_test_file()
            self.assertEqual(os.listdir(folder), [])
            self.assertEqual(os.fstat(file).st_size, 3 * benchmark.WRITE_BYTES)
            os.close(file)

    def test_a_full_disk_gives_no_file(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(
            benchmark, "DATA_FOLDER", folder
        ), mock.patch.object(benchmark.os, "write", side_effect=OSError("No space left")):
            self.assertIsNone(benchmark.make_test_file())
            self.assertEqual(os.listdir(folder), [])

    def test_it_ends_when_nobody_looks(self):
        class Ended(Exception):
            pass

        with tempfile.TemporaryDirectory() as folder:
            pathlib.Path(folder, "seen").touch()
            clock = iter(range(0, 10_000, 30))
            with mock.patch.object(benchmark.time, "monotonic", lambda: next(clock)), mock.patch.object(
                benchmark.time, "sleep"
            ), mock.patch.object(benchmark.os, "_exit", side_effect=Ended), self.assertRaises(Ended):
                benchmark.end_without_fleet(folder)


if __name__ == "__main__":
    unittest.main()
