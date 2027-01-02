"""Tests for the parts of fleet-audit that read text. Run: python3 -m unittest discover bootstrap/roles/audit/tests

The samples were recorded on fresh machines after setup, with the addresses replaced by example ones.
"""

import base64
import contextlib
import hashlib
import http.client
import importlib.machinery
import importlib.util
import io
import ipaddress
import json
import os
import pathlib
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

TESTS = pathlib.Path(__file__).parent
SAMPLES = sorted((TESTS / "samples").iterdir())
STORAGE = TESTS / "storage"
SMART = TESTS / "smart"
FIREWALL = TESTS / "proxmox-firewall"

sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("fleet_audit", str(TESTS.parent / "files" / "fleet-audit"))
audit = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_audit", loader))
loader.exec_module(audit)

EXAMPLE_KEY_BLOB = b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + b"\x07" * 32
EXAMPLE_KEY = "ssh-ed25519 " + base64.b64encode(EXAMPLE_KEY_BLOB).decode()


class RecordedSamples(unittest.TestCase):
    """The same expectations hold on every supported system."""

    def for_each_sample(self, name, check):
        for folder in SAMPLES:
            with self.subTest(system=folder.name):
                check((folder / name).read_text())

    def test_all_supported_systems_have_samples(self):
        self.assertEqual([folder.name for folder in SAMPLES], ["debian-13", "ubuntu-24.04", "ubuntu-26.04"])

    def test_ssh_settings(self):
        def check(text):
            settings = audit.parse_ssh_settings(text)
            self.assertEqual(sorted(settings["port"]), [22, 5822])
            self.assertEqual(settings["permitrootlogin"], "no")
            self.assertEqual(settings["passwordauthentication"], "no")
            self.assertEqual(settings["kbdinteractiveauthentication"], "no")
            self.assertEqual(settings["authorizedkeysfile"], [".ssh/authorized_keys", ".ssh/authorized_keys2"])
            self.assertEqual(settings["allowusers"], [])

        self.for_each_sample("sshd-T.txt", check)

    def test_listening_sockets(self):
        def check(text):
            sockets = audit.parse_listening(text)
            self.assertEqual(len(sockets), len(text.splitlines()))
            ssh_ports = {
                entry["port"] for entry in sockets if any(name == "sshd" for name, _ in entry["processes"])
            }
            self.assertEqual(ssh_ports, {22, 5822})
            tailnet = [entry for entry in sockets if entry["address"] == "100.64.0.10"]
            self.assertTrue(tailnet)
            self.assertEqual({entry["interface"] for entry in tailnet}, {"tailscale0"})

        self.for_each_sample("ss.txt", check)

    def test_addresses(self):
        def check(text):
            addresses = audit.select_reported_addresses(audit.parse_addresses(text))
            scopes = {(address["interface"], address["address"]): address["scope"] for address in addresses}
            self.assertEqual(scopes, {
                # Example addresses are reserved. A real one in their place is "public", see ClassifyAddress.
                ("eth0", "192.0.2.10"): "reserved",
                ("eth0", "2001:db8::10"): "reserved",
                ("eth0", "10.10.0.5"): "private",
                ("eth1", "10.20.0.2"): "private",
                ("tailscale0", "100.64.0.10"): "tailnet",
                ("tailscale0", "fd7a:115c:a1e0::10"): "tailnet",
            })

        self.for_each_sample("ip-address.json", check)

    def test_loaded_firewall(self):
        def check(text):
            policies, rules = audit.parse_iptables_save(text)
            loaded = audit.describe_loaded_ufw("ipv4", policies, rules)
            self.assertTrue(loaded["active"])
            self.assertEqual(loaded["policies"], {"input": "DROP", "forward": "DROP", "output": "ACCEPT"})
            self.assertIn("-A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT", loaded["rules"])
            self.assertNotIn("-A PREROUTING -j DOCKER", rules["filter"])
            self.assertEqual(audit.select_foreign_rules(rules), [])
            docker = audit.describe_docker_rules("", rules)
            self.assertEqual(len(docker["loaded"]), 12)
            self.assertTrue(docker["used_by_docker"])
            # Recorded with the rules of an older version.
            self.assertFalse(docker["tailnet_rules_come_first"])

        self.for_each_sample("iptables-save.txt", check)

    def test_ufw_rules(self):
        def check(text):
            rules = audit.parse_ufw_rules(text, "ipv4")
            self.assertEqual(
                [(rule["action"], rule["to_port"], rule["interface_in"], rule["comment"]) for rule in rules],
                [
                    ("allow", "any", "tailscale0", "fleet"),
                    ("allow", "22", None, "fleet"),
                    ("allow", "5822", None, "fleet"),
                    ("limit", "8443", None, "mail: guest"),
                ],
            )

        self.for_each_sample("user.rules", check)

    def test_operating_system(self):
        names = [audit.parse_operating_system((folder / "os-release.txt").read_text())["name"] for folder in SAMPLES]
        self.assertEqual(names, ["Debian GNU/Linux 13 (trixie)", "Ubuntu 24.04.5 LTS", "Ubuntu 26.04.1 LTS"])

    def test_processor(self):
        def check(text):
            self.assertEqual(audit.parse_processor(text, 2), {
                "model": "DO-Regular", "maximum_megahertz": None, "sockets": 1, "cores": 2, "threads": 2,
            })

        self.for_each_sample("lscpu.json", check)

    def test_disks_and_where_they_are_mounted(self):
        for folder, places in zip(SAMPLES, [["/", "/boot/efi"], *[["/", "/boot", "/boot/efi"]] * 2], strict=True):
            with self.subTest(system=folder.name):
                mounts = audit.parse_mounts((folder / "mountinfo.txt").read_text())
                disk, settings = audit.parse_disks((folder / "lsblk.json").read_text(), mounts)
                self.assertEqual((disk["name"], disk["size_bytes"], disk["arrays"]), ("vda", 80 * 1024**3, []))
                self.assertEqual(disk["mount_points"], places)
                # The small disk on which the provider hands over its settings.
                self.assertEqual((settings["name"], settings["mount_points"]), ("vdb", []))
                self.assertEqual([path for mount in mounts for path in mount["mount_points"]], places)

    def test_names_that_the_provider_gives_addresses(self):
        def check(text):
            named = {entry["address"]: entry["name"] for entry in audit.parse_cloud_init(text)["addresses"]}
            self.assertEqual(named, {
                "192.0.2.10": "public-ipv4",
                "2001:db8::10": "public-ipv6",
                "10.10.0.5": "anchor-ipv4",
                "10.20.0.2": "private-ipv4",
            })

        self.for_each_sample("instance-data.json", check)

    def read_packages(self, folder):
        packages = audit.parse_packages((folder / "dpkg-query.txt").read_text())
        sources = audit.parse_package_sources((folder / "apt-sources.txt").read_text())
        return packages, audit.parse_package_versions((folder / "apt-versions.txt").read_text(), sources)

    def test_packages_with_their_origin(self):
        for folder, name, others in zip(SAMPLES, ["Debian", "Ubuntu", "Ubuntu"], [{}, {}, {"docker-ce": "Docker"}], strict=True):
            with self.subTest(system=folder.name):
                packages = audit.describe_packages(*self.read_packages(folder))
                origins = {package["name"]: package["source"] for package in packages}
                self.assertEqual(origins, {**dict.fromkeys(["adduser", "curl", "libtirpc3t64", "openssl", "tzdata"], name), **others})
                self.assertEqual(set(packages[0]), {"name", "version", "architecture", "source"})

    def test_waiting_updates(self):
        for folder, expected in zip(SAMPLES, [
            ("openssl", "3.5.9-1~deb13u1", "3.5.10-1~deb13u1"),
            # Held, and listed all the same.
            ("curl", "8.5.0-2ubuntu10", "8.5.0-2ubuntu10.18"),
            ("libtirpc3t64", "1.3.7-0.1", "1.3.7-0.1ubuntu0.1"),
        ], strict=True):
            with self.subTest(system=folder.name):
                waiting = audit.list_waiting_updates(*self.read_packages(folder))
                self.assertEqual(
                    [(update["name"], update["installed"], update["available"], update["is_security"]) for update in waiting],
                    [(*expected, True)],
                )

    def test_timers(self):
        def check(text):
            timers = {timer["unit"]: timer for timer in audit.parse_timers(text)}
            self.assertEqual(timers["apt-daily.timer"]["starts"], "apt-daily.service")
            for moment in (timers["apt-daily.timer"]["next_run_at"], timers["apt-daily.timer"]["last_run_at"]):
                self.assertRegex(moment, r"^202[67]-\d\d-\d\dT\d\d:\d\d:\d\dZ$")

        self.for_each_sample("timers.json", check)

    def test_interfaces_routes_and_dns_servers(self):
        self.for_each_sample("ip-link.json", lambda text: self.assertEqual(audit.parse_interfaces(text, lambda name: None), [
            {"name": "eth0", "hardware_address": "02:00:00:00:00:01", "is_up": True, "megabits_per_second": None},
        ]))
        self.for_each_sample("ip-route.json", lambda text: self.assertEqual(audit.parse_routes("ipv4", text), [
            {"family": "ipv4", "destination": "default", "gateway": "192.0.2.1", "interface": "eth0"},
            {"family": "ipv4", "destination": "192.0.2.0/24", "gateway": None, "interface": "eth0"},
        ]))
        self.for_each_sample("resolvectl-dns.txt", lambda text: self.assertEqual(
            audit.parse_link_servers(text), [{"address": address, "interface": "eth0"} for address in ("1.1.1.1", "8.8.8.8")]
        ))

    def test_newer_release(self):
        for folder, later in zip(SAMPLES, [None, "Ubuntu 26.04 LTS", None], strict=True):
            system = audit.parse_operating_system((folder / "os-release.txt").read_text())
            releases = (folder / "releases.csv").read_text()
            with self.subTest(system=folder.name):
                self.assertIsNone(audit.find_newer_release(system, releases, "2026-04-01"))
                self.assertEqual(audit.find_newer_release(system, releases, "2026-12-31"), later)

    def test_log_of_automatic_updates(self):
        for name in ("debian-13", "ubuntu-24.04"):
            with self.subTest(system=name):
                runs = audit.parse_update_runs((TESTS / "samples" / name / "unattended-upgrades.log").read_text())
                # Debian's has a line at the level ERROR that did not stop it.
                self.assertEqual([(run["result"], run["problem"]) for run in runs if run["result"]], [("succeeded", None)])


class CloudInit(unittest.TestCase):
    def test_format_of_digitalocean(self):
        # Made after the provider's documentation, not recorded.
        interfaces = {
            "public": [{"ipv4": {"ip_address": "192.0.2.10"}, "anchor_ipv4": {"ip_address": "10.10.0.5"}, "mac": "x"}],
            "private": [{"ipv4": {"ip_address": "10.20.0.2"}}],
        }
        answer = audit.parse_cloud_init(json.dumps({
            "v1": {"cloud_name": "digitalocean"}, "ds": {"meta_data": {"interfaces": interfaces}},
        }))
        self.assertEqual(answer["cloud"], "digitalocean")
        self.assertEqual(
            [(entry["address"], entry["name"]) for entry in answer["addresses"]],
            [("192.0.2.10", "public-ipv4"), ("10.10.0.5", "anchor_ipv4"), ("10.20.0.2", "private-ipv4")],
        )

    def test_other_data_is_never_reported(self):
        secret = {"user_data": "password: hunter2", "admin_pass": "hunter2"}
        for source in [
            "redacted for non-root user", None, [], {"meta_data": "hunter2"}, {"network_json": "hunter2"},
            {"network_json": {"networks": None}}, {"meta_data": {**secret, "interfaces": {"public": "hunter2"}}, **secret},
            {"network_json": {"networks": [{"id": "network0", "type": "ipv4_dhcp"}]}},
        ]:
            with self.subTest(source=source):
                answer = audit.parse_cloud_init(json.dumps({"ds": source}))
                self.assertEqual(answer, {"cloud": None, "addresses": []})


class Storage(unittest.TestCase):
    def test_each_filesystem_counts_once(self):
        mounts = audit.parse_mounts("""\
20 1 8:1 / / rw - ext4 /dev/sda1 rw
21 20 8:1 /srv/data /home/data rw - ext4 /dev/sda1 rw
22 20 0:40 /@home /home rw - btrfs /dev/sdb rw
23 20 0:40 /@logs /var/log rw - btrfs /dev/sdb rw
24 20 7:0 / /snap/core/1 ro - squashfs /dev/loop0 ro
25 20 7:1 / /mnt/image rw - ext4 /dev/loop1 rw
26 20 0:50 / /mnt/share rw - nfs4 192.0.2.10:/share rw
27 20 0:51 / /run rw - tmpfs tmpfs rw
28 20 8:17 /only /mnt/with\\040space rw - xfs /dev/sdc1 rw
""")
        self.assertEqual(
            [(mount["source"], mount["mount_points"]) for mount in mounts],
            [("/dev/sda1", ["/"]), ("/dev/sdb", ["/home", "/var/log"]), ("/dev/sdc1", ["/mnt/with space"])],
        )

    def test_a_zfs_pool_counts_once(self):
        no_inodes = {"inodes_total": None, "inodes_used": None}
        mounts = audit.parse_mounts(
            "20 1 0:30 / / rw - zfs tank/system rw\n21 20 0:31 / /srv rw - zfs tank/data rw\n"
        )
        def measure(place):
            size = {"/": 100, "/srv": 300}[place]
            return {"size_bytes": size, "used_bytes": 10, "free_bytes": size - 10}

        expected = {"type": "zfs", "mount_points": ["/", "/srv"], "read_only": False}
        pool_sizes = audit.parse_pool_sizes("tank\t150\t200\n")
        self.assertEqual(
            audit.measure_filesystems(mounts, pool_sizes, measure),
            [{**expected, "size_bytes": 350, "used_bytes": 150, "free_bytes": 200, "options": ["rw"], **no_inodes}],
        )
        # The parts use space together, and nobody says how much.
        self.assertEqual(
            audit.measure_filesystems(mounts, {}, measure),
            [{**expected, "size_bytes": 300, "used_bytes": None, "free_bytes": None, "options": ["rw"], **no_inodes}],
        )
        self.assertEqual(audit.measure_filesystems(mounts[:1], {}, measure)[0]["used_bytes"], 10)

    def test_a_filesystem_is_read_only_when_all_of_it_is(self):
        mounts = audit.parse_mounts("""\
20 1 8:1 / / rw - ext4 /dev/sda1 rw
21 20 8:1 / /srv/copy ro,relatime - ext4 /dev/sda1 rw
22 20 8:2 / /srv/old ro,relatime shared:1 - ext4 /dev/sda2 rw
23 20 8:3 / /srv/broken rw,relatime - ext4 /dev/sda3 ro,errors=remount-ro
""")
        self.assertEqual([mount["read_only"] for mount in mounts], [False, True, True])

    def test_a_filesystem_that_does_not_answer_is_a_problem(self):
        def fail(_):
            raise OSError(5, "Input/output error")

        mounts = audit.parse_mounts("20 1 8:1 / / rw - ext4 /dev/sda1 rw\n")
        self.assertEqual(audit.measure_filesystems(mounts, {}, fail).problems, ["/: Input/output error"])

    def test_disks_in_arrays(self):
        def part(name, kind, children=(), filesystem=None, label=None, identifier=None):
            return {
                "name": name, "path": f"/dev/{name}", "maj:min": name, "type": kind, "size": 100, "rota": False,
                "tran": None, "fstype": filesystem, "label": label, "uuid": identifier, "children": list(children),
            }

        array = part("md0", "raid1", [part("group-root", "lvm")])
        disks = audit.parse_disks(json.dumps({"blockdevices": [
            part("sdb", "disk", [part("sdb1", "part", [array])]),
            part("nvme0n1", "disk", [part("nvme0n1p1", "part", filesystem="zfs_member", label="tank")]),
            *[part(name, "disk") for name in ("zram0", "nbd0", "zd0", "rbd0")],
            *[part(name, "disk", filesystem="btrfs", identifier="x") for name in ("sdc", "sdd")],
            part("sde", "disk", filesystem="btrfs", identifier="y"),
            part("sdf", "disk", [part("pve-vm--100--disk--0", "lvm", filesystem="zfs_member", label="guest")]),
            part("sdg", "disk", [part("md1", "raid1", filesystem="zfs_member", label="tank")]),
            part("sr0", "rom"),
            part("loop0", "loop"),
        ]}), audit.parse_mounts(
            "20 1 group-root / / rw - ext4 /dev/mapper/group-root rw\n21 20 0:30 / /srv rw - zfs tank/data rw\n"
            "22 20 0:40 / /home rw - btrfs /dev/sdc rw\n"
        ))
        self.assertEqual(
            [(disk["name"], disk["arrays"], disk["mount_points"]) for disk in disks],
            [
                ("nvme0n1", ["tank (zfs)"], ["/srv"]), ("sdb", ["md0 (raid1)"], ["/"]),
                ("sdc", ["x (btrfs)"], ["/home"]), ("sdd", ["x (btrfs)"], ["/home"]), ("sde", [], []), ("sdf", [], []),
                ("sdg", ["md1 (raid1)", "tank (zfs)"], ["/srv"]),
            ],
        )

    def test_a_container_does_not_report_the_disks_of_its_host(self):
        with mock.patch.object(audit, "read_virtualization", lambda: {"type": "lxc", "is_container": True}):
            self.assertEqual(audit.run_check(audit.read_disks)["reason"], audit.INSIDE_CONTAINER)


class StorageOfMachines(unittest.TestCase):
    """Whole machines with made-up output. Running a real program is replaced by reading a file."""

    COMMANDS = {
        "lsblk": "lsblk.json", "zpool": "zpool-status.txt", "zfs": "zfs-list.txt", "pvs": "pvs.json", "lvs": "lvs.json",
        "btrfs filesystem show": "btrfs-show.txt", "btrfs filesystem df": "btrfs-df.txt",
    }

    @contextlib.contextmanager
    def machine(self, name, changes=None):
        """`changes` replaces the content of files. None takes the program away."""
        folder = STORAGE / name
        files = {path.name: path.read_text() for path in folder.iterdir()} | (changes or {})

        def run_command(arguments, accepted_codes=(0,)):
            command = next(key for key in self.COMMANDS if " ".join(arguments).startswith(key))
            text = files.get(self.COMMANDS[command])
            if text is None:
                raise audit.Unknown(audit.NOT_INSTALLED, f"{arguments[0]} not found")
            return text

        def read_text(path):
            return files[{"/proc/1/mountinfo": "mountinfo.txt", "/proc/mdstat": "mdstat.txt"}[path]]

        caches = [audit.read_mounts, audit.read_block_devices, audit.read_storage, audit.read_pool_sizes]
        with mock.patch.multiple(
            audit, run_command=run_command, read_text=read_text,
            read_virtualization=lambda: {"type": "none", "is_container": False},
            is_absent=lambda path: path == "/proc/mdstat" and "mdstat.txt" not in files,
            measure_filesystem=lambda place: {"size_bytes": 1000, "used_bytes": 400, "free_bytes": 550},
        ):
            for function in caches:
                function.cache_clear()
            try:
                yield audit.run_check(audit.read_disks), audit.run_check(audit.read_disk_groups)
            finally:
                for function in caches:
                    function.cache_clear()

    def read(self, name, changes=None):
        with self.machine(name, changes) as (disks, groups):
            self.assertEqual(disks["status"], "known", disks)
            return {disk["name"]: disk for disk in disks["value"]}, groups

    def list_members(self, group):
        return [(member["name"], member["disk"], member["role"], member["is_working"]) for member in group["members"]]

    def test_zfs_mirror_and_lvm(self):
        disks, groups = self.read("zfs-mirror")
        self.assertEqual(list(disks), ["nvme0n1", "nvme1n1", "sda"])
        disk = disks["nvme0n1"]
        self.assertEqual((disk["model"], disk["serial"]), ("Example NVMe 1TB", "EXAMPLE-NVME-0001"))
        self.assertEqual(
            [(volume["name"], volume["type_name"], volume["group"]) for volume in disk["volumes"]],
            [
                ("nvme0n1p1", "BIOS boot", None), ("nvme0n1p2", "EFI System", None),
                ("nvme0n1p3", "Solaris /usr & Apple ZFS", "zfs:rpool"),
            ],
        )
        self.assertEqual([(volume["name"], volume["group"]) for volume in disks["sda"]["volumes"]], [("sda", "lvm:backup")])
        self.assertEqual(groups["status"], "known")
        pool, volume_group = groups["value"]
        self.assertEqual((pool["id"], pool["level"], pool["expected_members"]), ("zfs:rpool", "mirror", 2))
        self.assertEqual(
            self.list_members(pool), [("nvme0n1p3", "nvme0n1", "data", True), ("nvme1n1p3", "nvme1n1", "data", True)]
        )
        self.assertEqual((pool["used_bytes"], pool["free_bytes"]), (212 * 1024**3, 687 * 1024**3))
        self.assertEqual(pool["mount_points"], ["/", "/rpool", "/rpool/data"])
        self.assertEqual(self.list_members(volume_group), [("sda", "sda", "data", True)])
        self.assertEqual(volume_group["used_bytes"], 350 * 1024**3)
        # The disk of a guest is left out.
        self.assertEqual(
            [(volume["name"], volume["filesystem_type"], volume["mount_points"]) for volume in volume_group["volumes"]],
            [("files", "ext4", ["/mnt/backup"]), ("old-files", "ext4", ["/mnt/old-files"])],
        )

    def test_missing_programs_cost_only_what_they_know(self):
        _, groups = self.read("zfs-mirror", {"zpool-status.txt": None, "zfs-list.txt": None, "pvs.json": None})
        self.assertEqual(groups["status"], "partial")
        self.assertEqual(groups["problems"], ["ZFS: not installed", "LVM: not installed"])
        pool, volume_group = groups["value"]
        self.assertEqual((pool["level"], pool["size_bytes"], len(pool["members"])), (None, None, 2))
        self.assertEqual((volume_group["name"], volume_group["size_bytes"]), ("backup", None))
        self.assertEqual(self.list_members(volume_group), [("sda", "sda", "data", True)])
        _, groups = self.read("zfs-mirror", {"pvs.json": "half an answ"})
        self.assertEqual(groups["problems"], ["LVM: unexpected output"])

    def test_raid_with_a_missing_disk(self):
        disks, groups = self.read("raid1-missing-disk")
        self.assertEqual([volume["group"] for volume in disks["sda"]["volumes"]], ["raid:md0", "raid:md1"])
        boot, data = groups["value"]
        self.assertEqual((data["working_members"], data["is_running"]), (1, True))
        self.assertEqual((data["name"], data["level"], data["expected_members"]), ("md1", "raid1", 2))
        self.assertEqual(self.list_members(data), [("sda2", "sda", "data", True)])
        [volume] = data["volumes"]
        self.assertEqual((volume["encrypted"], volume["filesystem_type"], volume["mount_points"]), (True, "ext4", ["/"]))
        self.assertEqual((boot["name"], boot["expected_members"]), ("md0", 2))

    def test_btrfs_over_two_disks(self):
        disks, groups = self.read("btrfs-two-disks")
        [group] = groups["value"]
        self.assertEqual((group["name"], group["kind"], group["level"]), ("data", "btrfs", "raid1"))
        self.assertEqual(self.list_members(group), [("sdb", "sdb", "data", True), ("sdc", "sdc", "data", True)])
        self.assertEqual((group["mount_points"], group["used_bytes"]), (["/srv/data", "/srv/photos"], 400))
        self.assertEqual(disks["sdc"]["mount_points"], ["/srv/data", "/srv/photos"])
        # Shown with the group, and not a second time with each disk.
        self.assertEqual([volume["mount_points"] for volume in disks["sdc"]["volumes"]], [[]])
        self.assertEqual([volume["filesystem_type"] for volume in disks["sda"]["volumes"]], ["vfat", "swap", "ext4"])

    def test_btrfs_without_its_second_disk(self):
        lsblk = json.loads((STORAGE / "btrfs-two-disks" / "lsblk.json").read_text())
        lsblk["blockdevices"].pop()
        _, groups = self.read("btrfs-two-disks", {"lsblk.json": json.dumps(lsblk)})
        [group] = groups["value"]
        self.assertEqual((group["expected_members"], len(group["members"])), (2, 1))

    def test_a_disk_that_says_nothing_about_itself(self):
        disks, groups = self.read("no-model")
        self.assertEqual((disks["vda"]["model"], disks["vda"]["serial"], groups["value"]), (None, None, []))
        self.assertEqual(disks["vdb"]["volumes"], [])

    def test_virtual_disk(self):
        disks, _ = self.read("virtual-disk")
        self.assertEqual(
            [(volume["label"], volume["mount_points"]) for volume in disks["sda"]["volumes"]],
            [("cloudimg-rootfs", ["/"]), (None, []), ("UEFI", ["/boot/efi"]), ("BOOT", ["/boot"])],
        )

    def test_raid_arrays(self):
        arrays = audit.parse_raid_arrays("""\
Personalities : [raid1] [raid6] [raid5] [raid4]
md5 : active raid5 sde1[4](S) sdd1[3] sdc1[1](F) sdb1[0]
      1953260544 blocks super 1.2 level 5, 512k chunk, algorithm 2 [3/2] [U_U]
      [=>...................]  recovery =  6.6% (65001/976630272) finish=151.7min speed=100071K/sec

md9 : inactive sdf1[0](S)
      976630464 blocks super 1.2

md127 : inactive sdh[1](S) sdg[0](S)
      10402 blocks super external:imsm

md126 : active raid1 sdg[1] sdh[0]
      976759808 blocks super external:/md127/0 [2/2] [UU]

md3 : active (read-only) raid0 sdj[1] sdi[0]
      1953260544 blocks super 1.2 512k chunks

unused devices: <none>
""")
        self.assertEqual(list(arrays), ["md5", "md9", "md126", "md3"])
        self.assertEqual((arrays["md5"]["level"], arrays["md5"]["expected_members"]), ("raid5", 3))
        self.assertEqual(
            [(member["path"], member["role"], member["is_working"]) for member in arrays["md5"]["members"]],
            [
                ("/dev/sde1", "spare", True), ("/dev/sdd1", "data", True), ("/dev/sdc1", "data", False),
                ("/dev/sdb1", "data", True),
            ],
        )
        self.assertEqual((arrays["md9"]["level"], arrays["md9"]["members"][0]["role"]), (None, "data"))
        self.assertEqual((arrays["md3"]["level"], arrays["md3"]["expected_members"]), ("raid0", None))

    def test_zfs_pools(self):
        pools = audit.parse_pools("""\
  pool: tank
 state: DEGRADED
status: One or more devices could not be used because the label is missing or
\tinvalid.  Sufficient replicas exist for the pool to continue
\tfunctioning in a degraded state.
  scan: resilver in progress since Sun Dec 13 00:24:01 2026
\t1.2T / 3T scanned at 1G/s, 700G / 3T issued at 600M/s
config:

\tNAME                       STATE     READ WRITE CKSUM
\ttank                       DEGRADED     0     0     0
\t  raidz2-0                 DEGRADED     0     0     0
\t    /dev/sda1              ONLINE       0     0     0
\t    1234567890123456789    UNAVAIL      0     0     0  was /dev/sdb1
\t    /dev/sdc1              ONLINE       0     0     0
\tlogs
\t  mirror-1                 ONLINE       0     0     0
\t    /dev/sdd1              ONLINE       0     0     0
\tspares
\t  /dev/sde1                AVAIL

errors: No known data errors

  pool: plain
 state: ONLINE
config:

\tNAME         STATE     READ WRITE CKSUM
\tplain        ONLINE       0     0     0
\t  /dev/sdf1  ONLINE       0     0     0
\t  mirror-1   ONLINE       0     0     0
\t    /dev/sdg1  ONLINE       0     0     0
\t    /dev/sdh1  ONLINE       0     0     0

errors: No known data errors
""")
        self.assertEqual((pools["tank"]["level"], pools["tank"]["expected_members"]), ("raidz2", 3))
        self.assertEqual(
            [(member["path"], member["role"], member["is_working"]) for member in pools["tank"]["members"]],
            [
                ("/dev/sda1", "data", True), ("was sdb1", "data", False), ("/dev/sdc1", "data", True),
                ("/dev/sdd1", "log", True), ("/dev/sde1", "spare", True),
            ],
        )
        self.assertEqual((pools["plain"]["level"], pools["plain"]["expected_members"]), ("mixed", 3))

    def device(self, name, kind, filesystem, children=(), path=None, **changes):
        return {
            "name": name, "kname": name, "path": path or f"/dev/{name}", "maj:min": name, "type": kind, "size": 100,
            "rota": False, "tran": "sata", "fstype": filesystem, "label": None, "uuid": None,
            "children": list(children), **changes,
        }

    def test_a_disk_that_takes_the_place_of_another(self):
        def read(rows):
            [pool] = audit.parse_pools(
                "  pool: tank\nconfig:\n\n\tNAME  STATE  READ WRITE CKSUM\n\ttank  DEGRADED  0 0 0\n"
                "\t  mirror-0  DEGRADED  0 0 0\n\t    /dev/sda1  ONLINE  0 0 0\n" + rows + "\nerrors: none\n"
            ).values()
            members = [(member["path"], member["role"], member["is_working"]) for member in pool["members"]]
            return pool["expected_members"], members

        self.assertEqual(
            read("\t    replacing-1  UNAVAIL  0 0 0\n\t      123  UNAVAIL  0 0 0  was /dev/sdb1\n\t      /dev/sdb1  ONLINE  0 0 0\n"),
            (2, [("/dev/sda1", "data", True), ("was sdb1", "data", False), ("/dev/sdb1", "spare", True)]),
        )
        self.assertEqual(
            read(
                "\t    spare-1  DEGRADED  0 0 0\n\t      /dev/sdb1  FAULTED  0 0 0\n\t      /dev/sde1  ONLINE  0 0 0\n"
                "\tspares\n\t  /dev/sde1  INUSE\n"
            ),
            (2, [("/dev/sda1", "data", True), ("/dev/sdb1", "data", False), ("/dev/sde1", "spare", True)]),
        )

    def test_groups_on_encrypted_partitions(self):
        """zpool and the kernel name an opened partition dm-0, and lsblk does not."""
        def disk(letter, number, filesystem, label=None, children=()):
            opened = self.device(
                f"open{letter}", "crypt", filesystem, children, f"/dev/mapper/open{letter}", kname=f"dm-{number}", label=label
            )
            return self.device(f"sd{letter}", "disk", None, [self.device(f"sd{letter}1", "part", "crypto_LUKS", [opened])])

        pool = {"level": "mirror", "expected_members": 2, "members": [
            {"path": f"/dev/dm-{number}", "role": "data", "is_working": True} for number in (0, 1)
        ]}
        output = json.dumps({"blockdevices": [disk(*entry, "zfs_member", "tank") for entry in (("a", 0), ("b", 1))]})
        volumes, [group] = audit.describe_storage(output, [], audit.StorageFacts(pools={"tank": pool}))
        self.assertEqual(self.list_members(group), [("sda1", "sda", "data", True), ("sdb1", "sdb", "data", True)])
        self.assertEqual((volumes["sda"][0]["encrypted"], volumes["sda"][0]["group"]), (True, "zfs:tank"))

        output = json.dumps({"blockdevices": [disk(*entry, "linux_raid_member") for entry in (("a", 0), ("b", 1))]})
        raid = audit.parse_raid_arrays("md0 : active raid1 dm-1[1] dm-0[0]\n      1 blocks [2/2] [UU]\n")
        volumes, [group] = audit.describe_storage(output, [], audit.StorageFacts(raid=raid))
        self.assertEqual(self.list_members(group), [("sda1", "sda", "data", True), ("sdb1", "sdb", "data", True)])
        self.assertEqual(volumes["sdb"][0]["group"], "raid:md0")

    def test_groups_that_are_not_running(self):
        output = json.dumps({"blockdevices": [
            self.device("sda", "disk", "linux_raid_member"), self.device("sdb", "disk", "zfs_member", label="tank"),
        ]})
        raid = audit.parse_raid_arrays("md0 : inactive sda[0](S)\n      1 blocks super 1.2\n")
        _, groups = audit.describe_storage(output, [], audit.StorageFacts(raid=raid, pools={}))
        self.assertEqual([(group["id"], group["is_running"]) for group in groups], [("raid:md0", False), ("zfs:tank", False)])

    def test_an_array_is_known_without_the_list_of_the_kernel(self):
        array = self.device("md0", "raid1", "ext4")
        output = json.dumps({"blockdevices": [self.device(name, "disk", "linux_raid_member", [array]) for name in ("sda", "sdb")]})
        _, [group] = audit.describe_storage(output, [], audit.StorageFacts())
        self.assertEqual((group["id"], group["level"], group["is_running"]), ("raid:md0", "raid1", None))
        self.assertEqual(self.list_members(group), [("sda", "sda", "data", True), ("sdb", "sdb", "data", True)])

    def test_a_member_that_is_still_being_filled_does_not_count(self):
        array = audit.parse_raid_arrays("""\
md0 : active raid1 sdb[2] sda[0]
      1953260544 blocks super 1.2 [2/1] [U_]
      [=>...................]  recovery =  6.6% (65001/976630272) finish=151.7min speed=100071K/sec
""")["md0"]
        self.assertEqual((array["expected_members"], array["working_members"], len(array["members"])), (2, 1, 2))

    def test_a_surprise_costs_only_its_own_part(self):
        wrong = json.dumps({"report": [{"pv": [{"pv_name": "/dev/sda", "vg_name": "backup", "vg_size": None}]}]})
        disks, groups = self.read("zfs-mirror", {"pvs.json": wrong})
        self.assertEqual((len(disks), groups["problems"]), (3, ["LVM: unexpected output"]))
        with mock.patch.object(audit, "describe_storage", side_effect=TypeError):
            disks, groups = self.read("zfs-mirror")
        self.assertNotIn("volumes", disks["sda"])
        self.assertEqual(groups["status"], "unknown")

    def test_a_group_on_top_of_an_array(self):
        device = self.device
        volume = device("my--vg-root", "lvm", "xfs", path="/dev/mapper/my--vg-root")
        array = device("md0", "raid1", "LVM2_member", [volume])
        output = json.dumps({"blockdevices": [device(name, "disk", "linux_raid_member", [array]) for name in ("sda", "sdb")]})
        facts = audit.StorageFacts(
            raid=audit.parse_raid_arrays("md0 : active raid1 sdb[1] sda[0]\n      1 blocks [2/2] [UU]\n"),
            volume_groups=audit.parse_volume_groups(
                json.dumps({"report": [{"pv": [
                    {"pv_name": "/dev/md0", "vg_name": "my-vg", "vg_size": "100", "vg_free": "40"},
                    {"pv_name": "[unknown]", "vg_name": "my-vg", "vg_size": "100", "vg_free": "40"},
                    {"pv_name": "/dev/zd0", "vg_name": "guest", "vg_size": "100", "vg_free": "40"},
                    {"pv_name": "/dev/sdz", "vg_name": "", "vg_size": "", "vg_free": ""},
                ]}]}),
                json.dumps({"report": [{"lv": [
                    {"vg_name": "my-vg", "lv_name": "root", "lv_size": "60", "lv_layout": "linear"},
                    {"vg_name": "my-vg", "lv_name": "off", "lv_size": "10", "lv_layout": "thin,pool"},
                ]}]}),
            ),
        )
        mounts = audit.parse_mounts("20 1 0:9 / / rw - xfs /dev/mapper/my--vg-root rw\n")
        volumes, [raid, group] = audit.describe_storage(output, mounts, facts)
        self.assertEqual([volume["group"] for volume in volumes["sda"]], ["raid:md0"])
        self.assertEqual([volume["group"] for volume in raid["volumes"]], ["lvm:my-vg"])
        self.assertEqual((group["name"], group["expected_members"]), ("my-vg", 2))
        self.assertEqual(self.list_members(group), [("md0", None, "data", True)])
        self.assertEqual(
            [(volume["name"], volume["type_name"], volume["mount_points"]) for volume in group["volumes"]],
            [("root", None, ["/"]), ("off", "LVM thin pool", [])],
        )


class Processor(unittest.TestCase):
    def test_answer_in_levels(self):
        # Newer versions of lscpu put the details of a processor below its model.
        output = json.dumps({"lscpu": [{"field": "Vendor ID:", "data": "x", "children": [
            {"field": "Model name:", "data": "Example 9", "children": [
                {"field": "Core(s) per socket:", "data": "8"}, {"field": "Socket(s):", "data": "2"},
                {"field": "CPU max MHz:", "data": "4700.0000"},
            ]},
        ]}]})
        self.assertEqual(audit.parse_processor(output, 32), {
            "model": "Example 9", "maximum_megahertz": 4700, "sockets": 2, "cores": 16, "threads": 32,
        })

    def test_memory(self):
        text = "MemTotal:        4015928 kB\nMemFree: 1 kB\nHugePages_Total:       0\nSwapTotal:             0 kB\n"
        self.assertEqual(audit.parse_memory(text), {"total_kilobytes": 4015928, "swap_kilobytes": 0})


class OutgoingAddress(unittest.TestCase):
    def test_route(self):
        self.assertEqual(audit.parse_route('[{"dst":"1.1.1.1","dev":"eth0","prefsrc":"192.0.2.10"}]'), "192.0.2.10")
        self.assertIsNone(audit.parse_route(""))
        self.assertIsNone(audit.parse_route("[]"))


class ClassifyAddress(unittest.TestCase):
    def test_scopes(self):
        # The public ones belong to a well-known name server.
        for address, interface, scope in [
            ("1.1.1.1", "eth0", "public"),
            ("2606:4700:4700::1111", "eth0", "public"),
            ("::ffff:1.1.1.1", "eth0", "public"),
            ("10.10.0.5", "eth0", "private"),
            ("172.31.255.1", "eth0", "private"),
            ("172.32.0.1", "eth0", "public"),
            ("192.168.1.10", "eth0", "private"),
            ("fd00::1", "eth0", "private"),
            ("100.64.0.10", "tailscale0", "tailnet"),
            ("100.64.0.10", "eth0", "private"),
            ("100.128.0.1", "tailscale0", "public"),
            ("fd7a:115c:a1e0::10", "tailscale0", "tailnet"),
            ("fd7a:115c:a1e1::10", "tailscale0", "private"),
            ("172.17.0.1", "docker0", "docker"),
            ("172.18.0.1", "br-0123456789ab", "docker"),
            ("172.18.0.1", "br-lan", "private"),
            ("127.0.0.53%lo", None, "loopback"),
            ("::1", None, "loopback"),
            ("169.254.1.1", "eth0", "link_local"),
            ("fe80::1", "eth0", "link_local"),
            ("0.0.0.0", None, "any"),
            ("::", None, "any"),
            ("192.0.2.10", "eth0", "reserved"),
        ]:
            with self.subTest(address=address, interface=interface):
                self.assertEqual(audit.classify_address(address, interface), scope)

    def test_temporary_and_docker_addresses_are_left_out(self):
        addresses = audit.parse_addresses(json.dumps([
            {"ifname": "eth0", "addr_info": [
                {"family": "inet6", "local": "2001:db8::1", "prefixlen": 64},
                {"family": "inet6", "local": "2001:db8::2", "prefixlen": 64, "temporary": True},
            ]},
            {"ifname": "docker0", "addr_info": [{"family": "inet", "local": "172.17.0.1", "prefixlen": 16}]},
            {},
        ]))
        self.assertEqual(
            [address["address"] for address in audit.select_reported_addresses(addresses)], ["2001:db8::1"]
        )


class HideSecrets(unittest.TestCase):
    def test_secrets_are_hidden(self):
        for text in [
            "/bin/app --token hunter2",
            "/bin/app --db-password=hunter2 --port 80",
            "/bin/app --password 'hunter2 hunter2'",
            "API_TOKEN=hunter2 /bin/app",
            'SECRET_KEY="hunter2"',
            "KEY=hunter2",
            "curl -H 'X-Api-Key: hunter2' https://example.dev",
            "curl -H 'Authorization: Bearer hunter2' https://example.dev",
            "curl -u alex:hunter2 https://example.dev",
            r"curl -u alex\:hunter2 http\://example.dev",
            "https://alex:hunter2@example.dev/",
            r"http\://alex:hunter2@example.dev/",
            r"/bin/app --password\=hunter2",
            r"/bin/app PASSWORD\=hunter2",
            r"/bin/app --password hun\,hunter2",
            r"curl -H Authorization\: token hunter2",
            "curl --user alex:hunter2 https://example.dev",
            "https://alex:hunter2@hunter2@example.dev/",
            "https://example.dev/?access_token=hunter2&x=1",
            "mysql -phunter2 fleet",
            "mysql -u root -p hunter2",
            "sshpass -phunter2 ssh host",
            "tskey-auth-hunter2hunter2",
            "ghp_hunter2hunter2hunter2",
            "x -----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\nhunter2",
            "run hunter2hunter2HUNTER2hunter2",
            "run 0123456789abcdef0123456789hunter2abcdef".replace("hunter2", "abcdef"),
        ]:
            with self.subTest(text=text):
                hidden = audit.hide_secrets(text)
                self.assertNotIn("hunter2", hidden)
                self.assertIn(audit.HIDDEN, hidden)

    def test_long_text_is_cut_and_stays_fast(self):
        started = time.monotonic()
        for text in ("a" * 500_000, "pass" * 100_000):
            self.assertTrue(audit.hide_secrets(text).endswith(audit.CUT))
        self.assertLess(time.monotonic() - started, 2)

    def test_ordinary_text_stays(self):
        for text in [
            "alex ALL=(ALL:ALL) NOPASSWD: ALL",
            "alex ALL=(root) PASSWD: /usr/bin/apt",
            "%sudo ALL=(ALL:ALL) ALL",
            "PasswordAuthentication yes",
            "PubkeyAuthentication no",
            "Defaults passwd_tries=3, env_reset",
            "alex@laptop",
            "mail: guest",
            "/usr/bin/ssh -p 5822 atlas",
            "/usr/lib/x86_64-linux-gnu/app --config /etc/app/settings.yml",
            "-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT",
            "systemd-timesyncd-extra-long-name-2.service",
        ]:
            with self.subTest(text=text):
                self.assertEqual(audit.hide_secrets(text), text)


class AuthorizedKeys(unittest.TestCase):
    def test_fingerprint_comment_and_options(self):
        keys, invalid_lines = audit.parse_authorized_keys(
            f"# comment\n\n{EXAMPLE_KEY} alex@laptop\n"
            f'from="192.0.2.0/24",command="run --token hunter2, now",environment="A=hunter2",restrict {EXAMPLE_KEY}\n'
        )
        self.assertEqual(invalid_lines, [])
        self.assertEqual(keys[0]["comment"], "alex@laptop")
        # From: ssh-keygen -lf
        self.assertEqual(keys[0]["fingerprint"], "SHA256:gNSIRW+2Iyiuvsdp/bgjy38bvWHw6wQm3tuoXrl3WjQ")
        self.assertEqual(keys[1]["comment"], "")
        self.assertEqual(len(keys[1]["options"]), 4)
        self.assertEqual(keys[1]["options"][0], 'from="192.0.2.0/24"')
        self.assertNotIn("hunter2", json.dumps(keys))

    def test_other_lines_are_only_counted(self):
        text = "-----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\nssh-ed25519 aHVudGVyMg== x\nssh-ed25519 a x\n"
        self.assertEqual(audit.parse_authorized_keys(text), ([], [1, 2, 3, 4]))

    def test_places(self):
        account = {"name": "alex", "home": "/home/alex", "user_id": 1000}
        self.assertEqual(
            audit.list_key_files(["none", ".ssh/a", "%h/.ssh/a", "/etc/keys/%u-%U-%%"], account),
            ["/home/alex/.ssh/a", "/etc/keys/alex-1000-%"],
        )


class Firewall(unittest.TestCase):
    def test_ufw_is_off_after_disable(self):
        # "ufw disable" leaves this jump behind.
        policies, rules = audit.parse_iptables_save("*filter\n:INPUT ACCEPT [0:0]\n-A INPUT -j ufw-before-input\n")
        loaded = audit.describe_loaded_ufw("ipv4", policies, rules)
        self.assertFalse(loaded["active"])
        self.assertEqual(loaded["policies"]["input"], "ACCEPT")

    def test_foreign_rules_are_found(self):
        known = {
            "filter": [
                "-A INPUT -j ufw-before-input", "-A FORWARD -j DOCKER-USER", "-A DOCKER-USER -j RETURN",
                "-A DOCKER-USER -m comment --comment fleet -j DROP", "-A ts-input -j ACCEPT",
                "-A FORWARD -i docker0 -o docker0 -j ACCEPT",
                "-A FORWARD -o br-0123456789ab -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT",
            ],
            "nat": [
                "-A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER",
                "-A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -j MASQUERADE",
            ],
            "raw": ["-A PREROUTING -d 172.17.0.2/32 ! -i docker0 -j DROP"],
            "mangle": ["-A FORWARD -j fleet-tailnet", "-A fleet-tailnet -o tailscale0 -m comment --comment fleet -j DROP"],
        }
        foreign = [
            ("filter", "-A INPUT -p tcp -m tcp --dport 9100 -j ACCEPT"),
            ("filter", '-A INPUT -m comment --comment " -j ts-" -j ACCEPT'),
            ("filter", "-A DOCKER-USER -m comment --comment fleet-not -j ACCEPT"),
            ("filter", "-A FORWARD -o docker0 -j ACCEPT"),
            ("nat", "-A PREROUTING -p tcp -m tcp --dport 2222 -j REDIRECT --to-ports 22"),
            ("mangle", "-A fleet-tailnet -j ACCEPT"),
        ]
        rules = {table: list(entries) for table, entries in known.items()}
        for table, rule in foreign:
            rules[table].append(rule)
        self.assertEqual([(entry["table"], entry["rule"]) for entry in audit.select_foreign_rules(rules)], foreign)

    def find_openings(self, *rules, policy="DROP", ports=(5822,)):
        chains = "".join(f":{chain} - [0:0]\n" for chain in ("ufw-before-input", "ufw-user-input", "ufw-user-limit-accept", "mine"))
        text = f"*filter\n:INPUT {policy} [0:0]\n{chains}" + "".join(f"-A {rule}\n" for rule in rules)
        policies, by_table = audit.parse_iptables_save(text)
        return audit.find_ssh_openings(policies, by_table["filter"], ports)

    def test_openings_for_ssh_are_found_whoever_wrote_them(self):
        jumps = ["INPUT -j ufw-before-input", "ufw-before-input -j ufw-user-input"]
        for rule, source in (
            ("ufw-before-input -i eth0 -p tcp -m tcp --dport 5822 -j ACCEPT", None),
            ("INPUT -i eth0 -p tcp -m tcp --dport 5822 -j ACCEPT", None),
            ("ufw-user-input -s 203.0.113.0/24 -p tcp -m multiport --dports 80,5000:6000 -j ACCEPT", "203.0.113.0/24"),
            ("ufw-user-input -p tcp -m tcp ! --dport 80 -j ACCEPT", None),
            ("ufw-user-input ! -i tailscale0 -j ACCEPT", None),
            ("ufw-user-input ! -s 203.0.113.0/24 -j ACCEPT", None),
            ("ufw-user-input ! -p udp -j ACCEPT", None),
            ("ufw-user-input -m comment --comment -i -j ACCEPT", None),
            ("ufw-user-input -m recent --set --name DEFAULT --rsource -j ACCEPT", None),
            ("ufw-user-input -p tcp -m conntrack --ctstate NEW,ESTABLISHED -j ACCEPT", None),
            ("ufw-user-input -m conntrack --ctstate RELATED,ESTABLISHED,DNAT -j ACCEPT", None),
            ("ufw-user-input -m conntrack --ctstate UNTRACKED -j ACCEPT", None),
            ("ufw-user-input -m conntrack ! --ctstate INVALID -j ACCEPT", None),
            ("ufw-user-input -p tcp -m tcp --dport 5822 -j NFQUEUE --queue-num 1", None),
        ):
            with self.subTest(rule):
                self.assertEqual(self.find_openings(*jumps, rule), [{"rule": f"-A {rule}", "source": source, "ports": [5822]}])

    def test_openings_name_the_rule_that_leads_to_them(self):
        limit = ["INPUT -j ufw-user-input", "ufw-user-input -s 203.0.113.4/32 -p tcp -m tcp --dport 22 -j ufw-user-limit-accept",
                 "ufw-user-limit-accept -j ACCEPT"]
        self.assertEqual(self.find_openings(*limit), [])
        self.assertEqual(self.find_openings(*limit, ports=[22, 5822]), [{
            "rule": f"-A {limit[1]}, then -A {limit[2]}", "source": "203.0.113.4/32", "ports": [22],
        }])
        self.assertEqual(self.find_openings("mine -j ACCEPT"), [])
        self.assertEqual(self.find_openings(policy="ACCEPT", ports=[22, 5822])[0]["ports"], [22, 5822])
        self.assertEqual(audit.find_ssh_openings({}, [], [22])[0]["rule"], "-P INPUT ACCEPT")

    def test_every_ssh_server_behind_a_socket_unit_is_found(self):
        sockets = (
            "Listen=0.0.0.0:22 (Stream)\nListen=[::]:22 (Stream)\nId=ssh.socket\n\n"
            "Listen=[::]:2322 (Stream)\nId=mine.socket\n\nListen=[::]:9090 (Stream)\nId=cockpit.socket\n\n"
            "Listen=/run/dbus/system_bus_socket (Stream)\nId=dbus.socket\n"
        )
        services = {"mine@.service": "ExecStart=-/usr/sbin/sshd -i\n", "cockpit.service": "ExecStart=/usr/lib/cockpit/cockpit-tls\n"}
        found = audit.find_ssh_socket_ports(sockets, lambda names: "".join(services.get(name, "") for name in names))
        self.assertEqual(found, {22, 2322})

    def test_rule_without_a_target_is_not_understood(self):
        with self.assertRaises(audit.Unknown):
            self.find_openings("INPUT -i eth0 -p tcp")
        self.assertEqual(self.find_openings("INPUT -i lo -p tcp", "INPUT -p udp"), [])

    def test_rule_that_only_takes_notes_is_no_opening(self):
        limit = "INPUT -s 192.168.1.0/24 -p tcp -m tcp --dport 5822 -m conntrack --ctstate NEW -m recent"
        self.assertEqual(self.find_openings(f"{limit} --set --name DEFAULT --mask 255.255.255.255 --rsource"), [])

    def test_what_cannot_let_a_stranger_in_is_no_opening(self):
        self.assertEqual(self.find_openings(
            "INPUT -j ufw-before-input",
            "ufw-before-input -i lo -j ACCEPT",
            "ufw-before-input -i tailscale0 -j ACCEPT",
            "ufw-before-input -i br-0123456789ab -j ACCEPT",
            "ufw-before-input -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT",
            "ufw-before-input -p udp -m udp --dport 5822 -j ACCEPT",
            "ufw-before-input -p ipv6-icmp -j ACCEPT",
            "ufw-before-input ! -p tcp -j ACCEPT",
            "ufw-before-input -p tcp -m tcp --dport 443 -j ACCEPT",
            "ufw-before-input -p tcp -m tcp ! --dport 5822 -j ACCEPT",
            "ufw-before-input -p tcp -m tcp --dport 5822 -j DROP",
        ), [])

    # What the packages of UFW bring, as far as it matters here.
    def test_protocols_have_other_names(self):
        for name, expected in (("TCP", True), ("6", True), ("0", True), ("all", True), ("17", False), ("UDP", False)):
            with self.subTest(name):
                options = audit.read_rule_options(f"-A ufw-user-input -p {name} --dport 22 -j ACCEPT")
                self.assertEqual(audit.can_let_in(options, 22), expected)

    def find_boot_ports(self, name, text, services=None, addresses=None, variables=None):
        asked = []

        def read_addresses(options):
            asked.append(options)
            return addresses or ["0.0.0.0:22", "[::]:22"]

        ports = audit.find_boot_ports(
            name, text, lambda names: "".join((services or {}).get(one, "") for one in names), read_addresses, lambda _: variables or {},
        )
        return ports, asked

    def test_ssh_servers_that_start_with_the_machine_are_found(self):
        second = "[Service]\nExecStart=/usr/sbin/sshd -D -f /etc/ssh/second.conf -oPort=2222 $SSHD_OPTS\n"
        ports, asked = self.find_boot_ports("second.service", second, addresses=["0.0.0.0:2222"], variables={"SSHD_OPTS": "-p 2223"})
        self.assertEqual((ports, asked), ({2222}, [["-f", "/etc/ssh/second.conf", "-o", "Port=2222", "-p", "2223"]]))
        self.assertEqual(self.find_boot_ports("own.service", "ExecStart=/usr/sbin/sshd -D\n", addresses=["127.0.0.1:2222"])[0], set())
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -F -p 2200 -p [::]:2201\n")[0], {2200, 2201})
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -F\n")[0], {22})
        self.assertEqual(self.find_boot_ports("nginx.service", "ExecStart=/usr/sbin/nginx -g 'daemon off;'\n"), (set(), []))

    def test_sockets_that_start_an_ssh_server_are_found(self):
        text = "[Socket]\nListenStream=22\nAccept=no\n[Socket]\nListenStream=\nListenStream=0.0.0.0:5822\nListenStream=[::]:5822\n"
        self.assertEqual(self.find_boot_ports("ssh.socket", text)[0], {5822})
        self.assertEqual(self.find_boot_ports("ssh.socket", "ListenStream=*:22\nListenStream=vsock::23\nListenStream=/run/ssh\nListenStream=127.0.0.1:24\n")[0], {22})
        mine = {"mine@.service": "ExecStart=-/usr/sbin/sshd -i\n"}
        self.assertEqual(self.find_boot_ports("mine.socket", "ListenStream=2322\n", mine)[0], {2322})
        self.assertEqual(self.find_boot_ports("cockpit.socket", "ListenStream=9090\n", {"cockpit.service": "ExecStart=/usr/lib/cockpit-tls\n"})[0], set())

    def test_ssh_servers_behind_a_shell_and_variables_are_found(self):
        shell = "ExecStart=/bin/sh -c 'exec /usr/sbin/sshd -D -p 2323'\n"
        self.assertEqual(self.find_boot_ports("shell.service", shell)[1], [["-p", "2323"]])
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -p $PORT\n", variables={"PORT": "2200"})[0], {2200})
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -p 127.0.0.1:2200\n")[0], set())
        self.assertEqual(self.find_boot_ports("keys.service", "ExecStart=/usr/sbin/sshd-keygen\n"), (set(), []))
        with tempfile.NamedTemporaryFile("w") as file:
            file.write("OPTS=-p2324\n")
            file.flush()
            text = f'Environment="FIRST=a b" OPTS=-p1\nEnvironmentFile=-{file.name}\nEnvironmentFile=-/nowhere\n'
            self.assertEqual(audit.read_unit_variables(text), {"FIRST": "a b", "OPTS": "-p2324"})

    def test_settings_of_other_programs_are_not_read(self):
        def fail(_):
            raise ValueError
        self.assertEqual(audit.find_boot_ports("web.service", "ExecStart=/usr/bin/web\nEnvironment=MSG=it's\n", None, None, fail), set())

    def test_openings_of_a_real_machine(self):
        for folder in SAMPLES:
            policies, rules = audit.parse_iptables_save((folder / "iptables-save.txt").read_text())
            with self.subTest(folder.name):
                # The samples leave out the rules of ufw-before-input, of which the last one leads to those of the owner.
                loaded = [*rules["filter"], "-A ufw-before-input -j ufw-user-input"]
                found = audit.find_ssh_openings(policies, loaded, [22, 5822, 8080])
                self.assertEqual([opening["ports"] for opening in found], [[22], [5822]])

    def test_rules_for_the_tailnet_must_come_first(self):
        text = "*mangle\n:FORWARD ACCEPT [0:0]\n:fleet-tailnet - [0:0]\n%s-A FORWARD -j fleet-tailnet\n"
        text += "-A fleet-tailnet -o tailscale0 -m comment --comment fleet -j DROP\nCOMMIT\n"
        for before, expected in (("", True), ("-A FORWARD -o tailscale0 -j ACCEPT\n", False)):
            docker = audit.describe_docker_rules(text % before, audit.parse_iptables_save(text % before)[1])
            self.assertEqual(docker["tailnet_rules_come_first"], expected)
            self.assertEqual((len(docker["in_file"]), len(docker["loaded"])), (1, 1))
        whole = text % ""
        emptied = "".join(line for line in whole.splitlines(True) if not line.startswith("-A fleet-tailnet "))
        for file_text, loaded_text in ((whole, emptied), (emptied, whole), (emptied, emptied)):
            docker = audit.describe_docker_rules(file_text, audit.parse_iptables_save(loaded_text)[1])
            self.assertFalse(docker["tailnet_rules_come_first"])

    def test_foreign_tables_are_found(self):
        output = "table ip filter\ntable ip6 nat\ntable inet f2b-table\ntable inet filter\ntable inet firewalld\n"
        self.assertEqual(audit.list_foreign_tables(output), ["inet filter", "inet firewalld"])

    def test_unusual_ufw_rules(self):
        rules = audit.parse_ufw_rules(
            "### tuple ### route:allow_log tcp 80 192.0.2.1 any 0.0.0.0/0 in_eth0!out_eth1\n"
            "### tuple ### deny any any 0.0.0.0/0 any 0.0.0.0/0 out_eth0\n"
            "### tuple ### allow tcp 80,443 0.0.0.0/0 any 0.0.0.0/0 Nginx%20Full - in\n",
            "ipv4",
        )
        self.assertEqual((rules[0]["direction"], rules[0]["action"], rules[0]["log"]), ("routed", "allow", "log"))
        self.assertEqual((rules[0]["interface_in"], rules[0]["interface_out"]), ("eth0", "eth1"))
        self.assertEqual((rules[1]["direction"], rules[1]["interface_out"]), ("out", "eth0"))
        self.assertEqual((rules[2]["to_application"], rules[2]["from_application"]), ("Nginx Full", None))
        self.assertEqual(rules[2]["comment"], "")

    def test_settings(self):
        settings = audit.describe_ufw_settings(
            audit.parse_shell_settings("# UFW\nENABLED=yes\nLOGLEVEL=low\n"),
            audit.parse_shell_settings('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\nDEFAULT_OUTPUT_POLICY="ACCEPT"\n'),
            {"starts_at_boot": False},
        )
        self.assertFalse(settings["starts_at_boot"])
        self.assertEqual(settings["default_policies"], {"incoming": "deny", "outgoing": "allow", "routed": None})


class Accounts(unittest.TestCase):
    def test_password_states_never_hold_the_hash(self):
        states = audit.parse_password_states("alex:$y$j9T$hash:1::::::\nroot:*:1::::::\nold:!$y$x:1::::::\nopen::1::::::\n")
        self.assertEqual(states, {"alex": "set", "root": "locked", "old": "locked", "open": "empty", "": "empty"})

    def test_password_outside_the_shadow_file(self):
        states = audit.merge_password_states("root::0:0::/:\nalex:x:1:1::/:\nmia:x:2:2::/:\n", "root:*:1\nalex:$y$h:1\n")
        self.assertEqual((states["root"], states["alex"], states["mia"]), ("empty", "set", "missing"))

    def test_unusual_account_lines(self):
        accounts, invalid_lines = audit.parse_accounts("evil:x:0:0::/root\n\n+::::::\nx\n")
        self.assertEqual([(account["name"], account["user_id"]) for account in accounts], [("evil", 0)])
        self.assertEqual(invalid_lines, [3, 4])

    def test_groups_named_in_sudo_rules(self):
        rules, _ = audit.parse_sudo_rules("%ops ALL=(ALL) ALL\n%#50 ALL=(ALL) ALL\nDefaults exempt_group=night\n")
        groups = audit.list_admin_groups(
            "ops:x:40:alex\nstaff:x:50:mia\nnight:x:60:zoe\nother:x:70:\n", [], audit.find_sudo_groups(rules)
        )
        self.assertEqual(groups, {"ops": ["alex"], "staff": ["mia"], "night": ["zoe"]})

    def test_a_comment_does_not_continue(self):
        rules, _ = audit.parse_sudo_rules("# note \\\nbob ALL=(ALL) NOPASSWD: ALL\nmia ALL= \\\n  ALL")
        self.assertEqual([rule["text"] for rule in rules], ["bob ALL=(ALL) NOPASSWD: ALL", "mia ALL= ALL"])

    def test_group_members_include_the_main_group(self):
        accounts, _ = audit.parse_accounts("alex:x:1000:1000::/home/alex:\nmia:x:1001:27::/home/mia:/bin/bash\n")
        self.assertEqual(accounts[0]["shell"], "/bin/sh")
        self.assertEqual(
            audit.list_admin_groups("sudo:x:27:alex\nusers:x:100:mia\ndocker:x:999:\n", accounts, {"sudo", "docker"}),
            {"sudo": ["alex", "mia"], "docker": []},
        )

    def test_sudo_rules(self):
        rules, includes = audit.parse_sudo_rules(
            "# NOPASSWD in a comment\nDefaults env_reset\nDefaults:mia !authenticate\nUser_Alias OPS = alex, \\\n  mia\n"
            "OPS ALL=(ALL) NOPASSWD: ALL # note\n#1000 ALL=(ALL) ALL\n@includedir /etc/sudoers.d\n#include /etc/extra\n"
        )
        self.assertEqual([(rule["text"], rule["without_password"]) for rule in rules], [
            ("Defaults env_reset", False),
            ("Defaults:mia !authenticate", True),
            ("User_Alias OPS = alex, mia", False),
            ("OPS ALL=(ALL) NOPASSWD: ALL", True),
            ("#1000 ALL=(ALL) ALL", False),
        ])
        self.assertEqual(includes, [("includedir", "/etc/sudoers.d"), ("include", "/etc/extra")])


class Programs(unittest.TestCase):
    def test_socket_addresses(self):
        self.assertEqual(audit.split_socket_address("127.0.0.53%lo:53"), ("127.0.0.53", "lo", 53))
        self.assertEqual(audit.split_socket_address("[fe80::1]%eth0:546"), ("fe80::1", "eth0", 546))
        self.assertEqual(audit.split_socket_address("*:80"), ("*", None, 80))

    def test_program_names_with_spaces_and_shared_sockets(self):
        line = 'tcp LISTEN 0 128 *:80 *:* users:(("web (main)",pid=12,fd=3),("web (main)",pid=12,fd=4),("b",pid=13,fd=3))'
        self.assertEqual(audit.parse_listening(line)[0]["processes"], [("b", 13), ("web (main)", 12)])

    def test_owning_unit(self):
        container_id = "ab" * 32
        for text, unit in [
            ("0::/system.slice/ssh.service\n", "ssh.service"),
            ("0::/user.slice/user-1000.slice/session-12.scope\n", "login session"),
            (f"0::/system.slice/docker-{container_id}.scope\n", "container web"),
            (f"0::/system.slice/docker-{'cd' * 32}.scope\n", "container (name unknown)"),
            ("0::/system.slice/system-getty.slice/getty@tty1.service\n", "getty@tty1.service"),
            ("0::/init.scope\n", "init.scope"),
            ("0::/user.slice/user-1000.slice/user@1000.service/ssh.service\n", "login session"),
            ("0::/system.slice/web.service/ssh.service\n", "web.service"),
            ("0::/system.slice/web.service/\u2028\n", "web.service"),
            ("0::/\n", None),
        ]:
            self.assertEqual(audit.name_owning_unit(text, {container_id: "web"}), unit)

    def test_units(self):
        states = audit.parse_units(
            "LoadState=loaded\nActiveState=active\nUnitFileState=disabled\n\n"
            "LoadState=not-found\nActiveState=inactive\nUnitFileState=\n"
        )
        self.assertEqual((states[0]["running"], states[0]["starts_at_boot"], states[1]), (True, False, None))


class Containers(unittest.TestCase):
    def test_only_published_ports_and_stable_names(self):
        ports = audit.list_container_ports([
            {"Names": ["/web"], "Image": "nginx:1.29", "Ports": [
                {"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8088, "Type": "tcp"},
                {"PrivatePort": 443, "Type": "tcp"},
            ]},
            {"Names": ["/panel.1.x7k"], "Image": "panel:1", "Labels": {"com.docker.swarm.service.name": "panel"},
             "Ports": [{"IP": "127.0.0.1", "PrivatePort": 3000, "PublicPort": 3000, "Type": "tcp"}]},
        ])
        self.assertEqual(
            [(port["container"], port["port"], port["scope"]) for port in ports],
            [("panel", 3000, "loopback"), ("web", 8088, "any")],
        )

    def test_service_ports(self):
        ports = audit.list_service_ports([
            {"Spec": {"Name": "panel", "TaskTemplate": {"ContainerSpec": {"Env": ["TOKEN=hunter2"]}}}, "Endpoint": {
                "Ports": [{"Protocol": "tcp", "TargetPort": 3000, "PublishedPort": 3000, "PublishMode": "host"}]}},
            {"Spec": {"Name": "database"}, "Endpoint": {}},
        ])
        self.assertEqual([(port["service"], port["port"], port["mode"]) for port in ports], [("panel", 3000, "host")])
        self.assertNotIn("hunter2", json.dumps(ports))


class ContainerDetails(unittest.TestCase):
    def read(self):
        containers = [audit.describe_container(details) for details in json.loads((TESTS / "docker" / "inspect.json").read_text())]
        return {container["name"]: container for container in containers}

    def test_running_container(self):
        web = self.read()["web"]
        self.assertEqual((web["image"], web["state"], web["restart_policy"]), ("nginx:1.29-alpine", "running", "unless-stopped"))
        self.assertTrue(web["image_id"].startswith("sha256:"))
        self.assertEqual(
            [(port["address"], port["port"], port["container_port"]) for port in web["ports"]],
            [("0.0.0.0", 8080, 80), ("::", 8080, 80), ("127.0.0.1", 8443, 443)],
        )
        self.assertEqual(web["volumes"], [
            {"source": "/srv/data", "target": "/data", "is_read_only": True},
            {"source": "webvol", "target": "/vol", "is_read_only": False},
        ])
        self.assertEqual((web["networks"], web["swarm_service"]), (["bridge"], None))
        self.assertEqual(web["compose_project"], 'pro"j$(id)\nx')

    def test_containers_that_are_off_show_the_ports_that_they_ask_for(self):
        containers = self.read()
        ports = [(port["port"], port["container_port"]) for port in containers["off"]["ports"]]
        self.assertEqual(ports, [(None, 80), (9000, 9000), (9001, 9001)])
        self.assertEqual((containers["off"]["state"], containers["never"]["state"]), ("exited", "created"))

    def test_ports_that_docker_chose_and_that_somebody_asked_for(self):
        details = json.loads((TESTS / "docker" / "inspect.json").read_text())[0]
        details["HostConfig"]["PortBindings"] = {
            "80/tcp": [{"HostIp": "", "HostPort": "40000"}, {"HostIp": "127.0.0.1", "HostPort": "0"}],
            "81/tcp": [{"HostIp": "", "HostPort": ""}], "82/tcp": [{"HostIp": "", "HostPort": "8000-8010"}],
        }
        details["NetworkSettings"]["Ports"] = {
            "80/tcp": [{"HostIp": "0.0.0.0", "HostPort": "40000"}, {"HostIp": "::", "HostPort": "40000"}, {"HostIp": "127.0.0.1", "HostPort": "32771"}],
            "81/tcp": [{"HostIp": "0.0.0.0", "HostPort": "32768"}], "82/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8003"}],
            # Asked for with --publish-all.
            "83/tcp": [{"HostIp": "0.0.0.0", "HostPort": "32769"}],
        }

        def read():
            return [(port["container_port"], port["port"], port["requested_port"]) for port in audit.describe_container_ports(details)]

        self.assertEqual(read(), [
            (80, 40000, 40000), (80, 32771, None), (80, 40000, 40000), (81, 32768, None), (82, 8003, None), (83, 32769, None),
        ])
        details["State"]["Running"] = False
        self.assertEqual(sorted(set(read()), key=str), [(443, None, None), (80, 40000, 40000), (80, None, None), (81, None, None), (82, None, None)])

    def test_only_names_of_variables(self):
        containers = self.read()
        self.assertIn("DB_PASSWORD", containers["web"]["environment_names"])
        self.assertNotIn("hunter2", json.dumps(containers))
        self.assertEqual(audit.list_environment_names(["A=1\nB=hunter2", "hunter2 with space", "C"]), ["A", "C", audit.HIDDEN])
        self.assertEqual(audit.list_environment_names(None), [])

    def ask(self, answers):
        with mock.patch.object(audit, "ask_docker", side_effect=lambda path: answers[path]):
            return audit.run_check(audit.read_all_containers)

    def test_a_container_that_goes_away_or_does_not_answer(self):
        details = json.loads((TESTS / "docker" / "inspect.json").read_text())[0]
        for status, expected, problems in ((404, "known", None), (500, "partial", ["container other: Docker answered 500"])):
            result = self.ask({
                "/containers/json?all=1": (200, [{"Id": "other"}, {"Id": "good"}]),
                "/containers/other/json": (status, {}), "/containers/good/json": (200, details),
            })
            self.assertEqual((result["status"], len(result["value"]), result.get("problems")), (expected, 1, problems))

    def test_a_container_in_an_unexpected_form_hides_no_other(self):
        details = json.loads((TESTS / "docker" / "inspect.json").read_text())[0]
        result = self.ask({
            "/containers/json?all=1": (200, [{"Id": "odd"}, {"Id": "good"}]),
            "/containers/odd/json": (200, {"Name": "x", "Config": {}}), "/containers/good/json": (200, details),
        })
        self.assertEqual((len(result["value"]), result["problems"]), (1, ["container odd: unexpected answer of Docker"]))

    def test_no_docker_and_a_stopped_one(self):
        for state, reason in ((None, "not installed"), ({"running": False}, "not running")):
            with mock.patch.object(audit, "read_units", return_value={"docker.service": state}):
                self.assertEqual(audit.run_check(audit.read_all_containers), {"status": "unknown", "reason": reason})


class NamedDockerBridges(unittest.TestCase):
    """Docker gives a bridge another name than br- and 12 digits when somebody asks for it, as Fleet does for its worker."""

    NETWORKS = [
        {"Name": "bridge", "Id": "a" * 64, "Driver": "bridge", "Options": {audit.BRIDGE_NAME_OPTION: "docker0"}},
        {"Name": "shop", "Id": "b" * 64, "Driver": "bridge", "Options": {audit.BRIDGE_NAME_OPTION: "shop0"}},
        {"Name": "lan", "Id": "c" * 64, "Driver": "bridge", "Options": {audit.BRIDGE_NAME_OPTION: "vmbr0"}},
        {"Name": "guests", "Id": "f" * 64, "Driver": "bridge", "Options": {audit.BRIDGE_NAME_OPTION: "vmbr1"}},
        {"Name": "plain", "Id": "d" * 64, "Driver": "bridge", "Options": None},
        {"Name": "cable", "Id": "e" * 64, "Driver": "macvlan", "Options": {audit.BRIDGE_NAME_OPTION: "eth0"}},
    ]
    PORTS = {"vmbr0": ["eno1", "veth12ab"], "vmbr1": ["veth101i0"], "shop0": ["veth34cd"]}

    def setUp(self):
        audit.read_named_docker_bridges.cache_clear()
        self.addCleanup(audit.read_named_docker_bridges.cache_clear)
        self.answer = (200, self.NETWORKS)
        for name, replacement in (("ask_docker", self.ask), ("list_bridge_ports", lambda bridge: self.PORTS.get(bridge, []))):
            patch = mock.patch.object(audit, name, replacement)
            patch.start()
            self.addCleanup(patch.stop)

    def ask(self, path):
        self.assertEqual(path, "/networks")
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    def test_the_name_is_the_one_in_the_file_of_fleet(self):
        compose = (TESTS.parents[1] / "fleet_app/files/compose.yaml").read_text()
        self.assertIn(f"{audit.BRIDGE_NAME_OPTION}: {audit.FLEET_BRIDGE}\n", compose)

    def test_only_bridges_of_docker_are_left_out(self):
        for name, is_own in (("br-fleet-worker", False), ("shop0", False), ("vmbr0", True), ("vmbr1", True), ("br0", True), ("br-lan", True), ("eth0", True)):
            with self.subTest(name=name):
                self.assertEqual(audit.is_own_interface(name), is_own)
                self.assertEqual(audit.classify_address("172.20.0.1", name), "private" if is_own else "docker")

    def test_docker_that_does_not_answer(self):
        for answer in (audit.Unknown("not running"), http.client.IncompleteRead(b""), (500, {"message": "x"}), (200, None), (200, [{}])):
            audit.read_named_docker_bridges.cache_clear()
            self.answer = answer
            with self.subTest(answer=answer):
                self.assertEqual(audit.read_named_docker_bridges(), {"br-fleet-worker"})

    def test_rules_of_docker_for_these_bridges(self):
        def list_foreign(bridge):
            rules = {
                "nat": [f"-A POSTROUTING -s 172.20.0.0/16 ! -o {bridge} -j MASQUERADE"],
                "filter": [f"-A FORWARD -i {bridge} ! -o {bridge} -j ACCEPT"],
            }
            return [entry["rule"] for entry in audit.select_foreign_rules(rules)]

        self.assertEqual((list_foreign("br-fleet-worker"), list_foreign("shop0")), ([], []))
        self.assertEqual((len(list_foreign("vmbr0")), len(list_foreign("br-lan"))), (2, 2))
        other = "-A POSTROUTING -s 172.20.0.0/16 -o br-fleet-worker -j SNAT --to-source 192.0.2.10"
        self.assertEqual(audit.select_foreign_rules({"nat": [other]}), [{"table": "nat", "rule": other}])


class CronJobs(unittest.TestCase):
    def test_jobs_of_the_system_and_of_a_user(self):
        text = '# x\nMAILTO=hunter2\n"A B" = hunter2\n17 *\t* * *\troot  cd / && run-parts /etc/cron.hourly\n@daily alex /bin/x\n'
        jobs, problems = audit.parse_crontab("/etc/cron.d/x", text)
        self.assertEqual(problems, [])
        self.assertEqual([(job["user"], job["schedule"], job["command"]) for job in jobs], [
            ("root", "17 * * * *", "cd / && run-parts /etc/cron.hourly"), ("alex", "@daily", "/bin/x"),
        ])
        jobs, _ = audit.parse_crontab("/var/spool/cron/crontabs/alex", "*/5 * * * * root is a word\n", "alex")
        self.assertEqual((jobs[0]["user"], jobs[0]["command"]), ("alex", "root is a word"))

    def test_secrets_in_commands_are_hidden(self):
        for command in [
            "mysqldump -uroot -phunter2 db", "PGPASSWORD=hunter2 pg_dump", "curl -u a:hunter2 x", "curl -u 'a:hunter2 hunter2' x",
            "curl https://a:hunter2@example.dev/", 'curl "https://example.dev/?a=1&token=hunter2"', "sshpass -p 'hunter2 hunter2' ssh x",
            "echo hunter2 | docker login --password-stdin", "echo hunter2 | sudo -S x", "redis-cli -a hunter2 ping", "zip -P hunter2 a b",
            "7z a -phunter2 x", "smbclient -U alex%hunter2 //x", "ldapsearch -x -w hunter2",
            "curl -fsSu a:hunter2 x", "curl --proxy-user a:hunter2 x", "echo 'hunter2|hunter2'|gpg --passphrase-fd 0 -c x",
            f"echo hunter2 {'x' * 2000} | docker login --password-stdin", "cat%hunter2", "cat %a%hunter2",
        ]:
            with self.subTest(command=command):
                # cron takes a % without a backslash for the start of the input.
                jobs, _ = audit.parse_crontab("/x", f"0 3 * * * {command}\n", "root")
                self.assertNotIn("hunter2", jobs[0]["command"])
                if not command.startswith("cat"):
                    self.assertNotIn("hunter2", audit.hide_secrets(command))
        self.assertEqual(audit.clean_cron_command(r"date +\%F"), "date +%F")

    def test_a_line_that_is_no_job_is_named_by_its_number(self):
        for line in ("hunter2 oops", "my-var=hunter2 a b c d e", "@hunter2 x y", "* * * * hunter2 x y", "* * * * *", "--data a --name b --password hunter2 x"):
            for user in ("root", None):
                self.assertEqual(audit.parse_crontab("/x", f"{line}\n", user), ([], ["/x: line 1 is no job"]), line)
        self.assertEqual(audit.parse_crontab("/x", "* * * * * a:hunter2 x\n")[0], [])

    def test_every_form_of_a_time(self):
        for schedule in ("*/5 0-6,22-23/2 1,15 jan-MAR Mon,wed", "-0 0~6 * * 7", "@Midnight", "@every_minute"):
            jobs, problems = audit.parse_crontab("/x", f"{schedule} /bin/x\n", "root")
            self.assertEqual(([job["schedule"] for job in jobs], problems), ([schedule], []))

    def test_a_hostile_text_takes_no_time(self):
        words = [
            "echo |", "echo ", "|sudo -S ", "mysql ", "mysql -p", "zip -", "-u a", "-u 'a:", "a://", "token", "token=", "-token ", "--token=\"",
            "Bearer ", "authorization", "authorization:", "-U a", "-aU ", "key =", "BEGIN ", "-----BEGIN ", "ldapx ", "[hidden]", "a.", "\\", "1a", "* ", "'",
        ]
        started = time.monotonic()
        for first in words:
            for second in ["", *words]:
                audit.hide_secrets((first + second) * 500)
        # 812 texts. A pattern that goes back and forth needs that long for a few of them.
        self.assertLess(time.monotonic() - started, 8)

    def test_a_huge_crontab_is_cut(self):
        jobs, problems = audit.parse_crontab("/x", "* * * * * a\n" * 5000 + "b\n" * 5000, "root")
        self.assertEqual((len(jobs), len(problems)), (audit.MAXIMUM_JOBS_PER_FILE, 1))

    def test_a_machine_without_cron(self):
        with mock.patch.object(audit, "is_absent", return_value=True):
            self.assertEqual(audit.run_check(audit.read_cron_jobs), {"status": "unknown", "reason": "not installed"})


class BootServices(unittest.TestCase):
    def test_descriptions_without_secrets_and_units_that_need_a_name(self):
        answers = ["a.service enabled enabled\ngetty@.service enabled enabled\n", "LoadState=loaded\nDescription=x --password hunter2 $(id)\n"]
        with mock.patch.object(audit, "run_command", side_effect=answers) as run:
            services = audit.read_boot_services()
        self.assertEqual(services, [
            {"unit": "a.service", "description": "x --password [hidden] $(id)"}, {"unit": "getty@.service", "description": None},
        ])
        self.assertNotIn("getty@.service", run.call_args[0][0])
        self.assertEqual(audit.parse_descriptions(["a"], "Description=x\u2028y\fz\n"), {"a": "x\u2028y\fz"})


class Updates(unittest.TestCase):
    SOURCES = {
        "a main": {"o": "Ubuntu", "a": "noble-updates"}, "b main": {"o": "Ubuntu", "a": "noble-security"},
        "c main": {"o": "Debian Backports", "a": "stable-backports"},
    }

    def find(self, *versions, candidate="3"):
        """Each version is its number and its sources, and the installed one has a star."""
        lines = ["x:", "  Installed: 1", f"  Candidate: {candidate}", "  Version table:"]
        for number, *sources in versions:
            lines.append(f" *** {number[1:]} 500" if number.startswith("*") else f"     {number} 500")
            lines += [f"        500 {source}" for source in sources]
        package = {"full_name": "x:amd64", "name": "x", "version": "1", "architecture": "amd64", "is_held": False}
        return audit.list_waiting_updates([package], audit.parse_package_versions("\n".join(lines), self.SOURCES))

    def test_a_fix_behind_a_later_version_still_counts(self):
        self.assertTrue(self.find(("3", "a main"), ("2", "b main"), ("*1", "a main"))[0]["is_security"])
        self.assertFalse(self.find(("3", "a main"), ("*1", "b main"))[0]["is_security"])

    def test_what_apt_would_not_install_is_not_waiting(self):
        self.assertEqual(self.find(("3", "c main"), ("*1", "a main"), candidate="1"), [])
        # A setting that prefers an older version.
        self.assertEqual(self.find(("*1", "a main"), ("0", "a main"), candidate="0"), [])
        self.assertEqual(self.find(("*1",), candidate="(none)"), [])

    def test_a_fix_that_a_setting_keeps_away_is_waiting(self):
        (update,) = self.find(("4", "a main"), ("3", "b main"), ("2", "b main"), ("*1", "a main"), candidate="1")
        self.assertEqual((update["available"], update["is_security"]), ("3", True))

    def test_a_program_that_hangs_is_asked_once(self):
        ask = mock.Mock(side_effect=audit.Unknown(audit.TIMED_OUT), __name__="ask")
        remembered = audit.remember(ask)
        for _ in range(3):
            self.assertRaises(audit.Unknown, remembered)
        self.assertEqual(ask.call_count, 1)

    def test_origin_of_a_version_that_the_lists_forgot(self):
        text = "x:\n  Candidate: 3\n     3 500\n        500 a main\n *** 1 100\n        100 /var/lib/dpkg/status\n"
        self.assertEqual(audit.find_origin(audit.parse_package_versions(text, self.SOURCES)["x"]["versions"]), "Ubuntu")
        self.assertIsNone(audit.find_origin([{"is_installed": True, "sources": []}]))

    def test_held_and_removed_packages(self):
        packages = audit.parse_packages(
            "a\ta\t1\tamd64\thold\tinstalled\nb\tb\t1\tamd64\tdeinstall\tconfig-files\nc:i386\tc\t2\ti386\tinstall\ttriggers-pending\n"
        )
        self.assertEqual([(package["name"], package["is_held"]) for package in packages], [("a", True), ("c", False)])

    def test_installation_that_was_cut_off(self):
        whole = b"a\tinstalled\nb\tconfig-files\n"
        with tempfile.TemporaryDirectory() as folder:
            lock, journal = pathlib.Path(folder, "lock-frontend"), pathlib.Path(folder, "updates")
            lock.touch()
            journal.mkdir()
            (journal / "tmp.i").touch()
            with mock.patch.multiple(audit, DPKG_LOCKS=[str(lock), f"{folder}/lock"], DPKG_JOURNAL=str(journal)):
                def read(output):
                    with mock.patch.object(audit, "run_command", return_value=output.decode()):
                        return audit.read_unfinished_packages()

                self.assertEqual(read(whole), {"is_cut_off": False, "packages": []})
                cut_off = {"is_cut_off": True, "packages": ["c:i386"]}
                self.assertEqual(read(whole + b"c:i386\thalf-configured\n"), cut_off)
                # apt has the lock while it works, also between two runs of dpkg, and then all of this is normal.
                holder = subprocess.Popen(
                    [sys.executable, "-c", "import fcntl, sys\nfile = open(sys.argv[1], 'r+')\nfcntl.lockf(file, fcntl.LOCK_EX)\nprint(flush=True)\nsys.stdin.read()", str(lock)],
                    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                )
                with holder:
                    holder.stdout.readline()
                    self.assertFalse(read(whole + b"c:i386\thalf-configured\n")["is_cut_off"])
                    holder.stdin.close()
                (journal / "0001").touch()
                self.assertEqual(read(whole), {"is_cut_off": True, "packages": []})

    def test_guard_for_the_installation_of_packages(self):
        folder = audit.PACKAGE_GUARD
        for path, is_used in [(f"{folder}:/usr/sbin:/usr/bin", True), (f"/usr/sbin:{folder}", False), ("", False)]:
            with self.subTest(path), mock.patch.object(audit, "require_ufw"), mock.patch.object(audit, "run_command", return_value=f"{path}\n"):
                self.assertEqual(audit.read_package_guard()["is_used"], is_used)

    def test_packages_without_an_answer_of_apt(self):
        packages = [{"full_name": "x", "name": "x", "version": "1", "architecture": "all", "is_held": False}]
        audit.read_waiting_updates.cache_clear()
        with mock.patch.object(audit, "read_installed_packages", return_value=packages), \
                mock.patch.object(audit, "read_package_versions", side_effect=audit.Unknown(audit.TIMED_OUT, "too slow")):
            result = audit.run_check(audit.read_packages)
            self.assertEqual((result["status"], result["value"][0]["source"]), ("partial", None))
            self.assertEqual(audit.run_check(audit.read_waiting_updates)["status"], "unknown")

    def test_updates_of_the_paid_plan(self):
        known = {"x": {"candidate": "2+esm", "versions": [
            {"version": "2+esm", "is_installed": False, "sources": []}, {"version": "1", "is_installed": True, "sources": []},
        ]}}
        package = {"full_name": "x", "name": "x", "version": "1"}
        self.assertEqual(audit.count_paid_updates([package], known, []), 1)
        # With the plan the same update is among those of the system.
        self.assertEqual(audit.count_paid_updates([package], known, [{"name": "x", "available": "2+esm"}]), 0)

    def test_kernel_of_the_next_start(self):
        for running, installed, pinned, expected in [
            ("6.12.122+deb13-amd64", ["6.12.122+deb13-amd64", "6.12.123+deb13-amd64"], None, "6.12.123+deb13-amd64"),
            ("6.8.0-99-generic", ["6.8.0-99-generic", "6.8.0-100-generic"], None, "6.8.0-100-generic"),
            ("7.0.14-37-pve", ["6.12.122+deb13-amd64", "7.0.14-37-pve", "7.0.2-9-pve"], None, None),
            # Another kind of kernel, and the kernel of a provider that is not on the disk.
            ("6.12.1+deb13-cloud-amd64", ["6.12.2+deb13-amd64"], None, None),
            ("6.1.0-custom", [], None, None),
            ("6.14.8-2-bpo12-pve", ["6.14.8-2-bpo12-pve", "6.14.11-1-pve"], None, "6.14.11-1-pve"),
            ("7.0.2-9-pve", ["7.0.2-9-pve", "7.0.14-37-pve"], "7.0.2-9-pve", None),
        ]:
            with self.subTest(running=running, pinned=pinned):
                self.assertEqual(audit.find_next_kernel(running, installed, pinned), expected)

    LOG = """\
2026-12-30 06:00:00,001 INFO Starting unattended upgrades script
2026-12-30 06:00:09,001 INFO No packages found that can be upgraded unattended and no pending auto-removals
2026-12-31 06:00:00,001 INFO Starting unattended upgrades script
2026-12-31 06:00:05,001 ERROR An error occurred: https://a:hunter2@example.dev
2026-12-31 06:00:05,002 ERROR The URI x failed to download, aborting
2026-12-31 18:00:00,001 INFO Starting unattended upgrades script
2026-12-31 18:00:01,001 INFO Initial blacklist:
"""

    def test_a_failed_automatic_run(self):
        runs = audit.parse_update_runs(self.LOG)
        self.assertEqual([run["result"] for run in runs], ["succeeded", "failed", None])
        good, bad, _ = (run["started_at"] for run in runs)
        found = audit.describe_automatic_run(runs, good + 10)
        self.assertEqual((found["result"], found["last_run_at"]), ("failed", audit.format_moment(bad)))
        self.assertEqual(found["last_success_at"], audit.format_moment(good + 10))
        self.assertTrue(found["problem"].startswith("An error occurred"))
        self.assertNotIn("hunter2", json.dumps(found))

    def test_a_package_that_was_left_out_is_a_problem_also_when_the_run_ended_well(self):
        runs = audit.parse_update_runs(
            "2026-12-31 06:00:00,001 INFO Starting unattended upgrades script\n"
            "2026-12-31 06:00:09,001 WARNING Package x has conffile prompt and needs to be upgraded manually\n"
        )
        found = audit.describe_automatic_run(runs, runs[0]["ended_at"] + 1)
        self.assertEqual((found["result"], found["last_success_at"]), ("failed", None))
        self.assertIn("upgraded manually", found["problem"])
        later = audit.describe_automatic_run(runs, runs[0]["ended_at"] + 86_400)
        self.assertEqual((later["result"], later["problem"]), ("succeeded", None))

    def test_the_stamp_counts_when_the_log_says_nothing(self):
        # A system in another language writes other sentences.
        runs = audit.parse_update_runs("2026-12-31 06:00:00,001 INFO Skript startet\n2026-12-31 06:00:09,001 INFO Alles aktuell\n")
        self.assertEqual(audit.describe_automatic_run(runs, runs[0]["started_at"] + 9)["result"], "succeeded")
        never = {"last_run_at": None, "last_success_at": None, "result": None, "problem": None}
        self.assertEqual(audit.describe_automatic_run([], None), never)


class LogDelivery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.file = pathlib.Path(folder.name) / "state.json"

    def read(self, state):
        self.file.write_text(json.dumps(state))
        return audit.run_check(lambda: audit.read_log_delivery(str(self.file)))

    def test_a_machine_that_sends_its_logs_nowhere(self):
        self.assertEqual(audit.run_check(lambda: audit.read_log_delivery(str(self.file)))["reason"], audit.NOT_INSTALLED)
        self.assertEqual(self.read({"urls": []})["reason"], audit.NOT_INSTALLED)

    def test_before_the_first_look(self):
        self.assertEqual(self.read({"urls": ["http://192.0.2.10:9427/insert/native"]})["reason"], audit.NOT_RUNNING)

    def test_log_servers_that_changed_after_the_last_look(self):
        answer = self.read({
            "urls": ["http://192.0.2.10:9427/insert/native", "http://192.0.2.11:9427/insert/native"],
            "delivery": {"servers": [
                {"url": "http://192.0.2.10:9427", "waiting_bytes": 5}, {"url": "http://192.0.2.12:9427", "waiting_bytes": 7},
            ]},
        })
        self.assertEqual(
            [(server["address"], server["waiting_bytes"]) for server in answer["value"]["servers"]],
            [("http://192.0.2.10:9427", 5), ("http://192.0.2.11:9427", 0)],
        )

    def test_what_was_lost(self):
        answer = self.read({
            "urls": ["http://192.0.2.10:9427/insert/native"],
            "delivery": {
                "servers": [{
                    "url": "http://192.0.2.10:9427", "counters": {"started": 1.0}, "waiting_bytes": 5,
                    "behind_since": "2027-01-01T08:00:00Z", "overflow_bytes": 7, "overflow_bytes_at": "2027-01-01T09:00:00Z",
                }],
                "buffer_bytes": 536871040, "looked_at": "2027-01-01T09:00:00Z", "suppressed_lines": 3,
                "suppressed_from": "app --password=made-up-secret",
            },
        })
        self.assertEqual(answer["status"], "known")
        server = answer["value"]["servers"][0]
        self.assertEqual((server["address"], server["waiting_bytes"], server["overflow_bytes"]), ("http://192.0.2.10:9427", 5, 7))
        self.assertEqual((server["overflow_at"], server["refused_blocks"], server["bytes_per_day"]), ("2027-01-01T09:00:00Z", 0, None))
        self.assertNotIn("made-up-secret", json.dumps(answer))


class SystemFacts(unittest.TestCase):
    def test_last_start(self):
        self.assertEqual(audit.parse_last_start("cpu 1\nbtime 1798723758\n"), {"started_at": "2026-12-31T13:29:18Z"})

    def test_maker_only_of_a_physical_machine(self):
        with tempfile.TemporaryDirectory() as folder:
            for name, text in (("sys_vendor", "Example  Systems \n"), ("product_name", "Default string\n"), ("product_serial", "EX-0001\n")):
                (pathlib.Path(folder) / name).write_text(text)
            with mock.patch.object(audit, "read_virtualization", return_value={"type": "none"}):
                self.assertEqual(audit.read_maker(folder), {
                    "maker": "Example Systems", "model": None, "serial": "EX-0001", "bios_version": None,
                })
            with mock.patch.object(audit, "read_virtualization", return_value={"type": "kvm"}):
                self.assertEqual(audit.run_check(lambda: audit.read_maker(folder))["reason"], "not installed")

    def test_empty_words_of_makers(self):
        for text in ("To Be Filled By O.E.M.", "System Serial Number", "0000000", "Not Specified", "..", "  "):
            self.assertIsNone(audit.clean_maker_text(text), text)
        self.assertEqual(audit.clean_maker_text("System x3650"), "System x3650")

    def test_interfaces_of_guests_and_containers_are_left_out(self):
        for name in ("lo", "docker0", "veth12ab", "br-0123456789ab", "tap900i0", "fwbr900i0", "fwpr900p0", "fwln900i0"):
            self.assertFalse(audit.is_own_interface(name), name)
        for name in ("eth0", "vmbr0", "tailscale0", "bond0", "br0"):
            self.assertTrue(audit.is_own_interface(name), name)

    def test_unusual_routes(self):
        routes = audit.parse_routes("ipv6", json.dumps([
            {"dst": "default", "nexthops": [{"gateway": "2001:db8::1", "dev": "eth0"}, {"gateway": "2001:db8::2", "dev": "eth1"}]},
            {"dst": "fe80::/64", "dev": "eth0"}, {"dst": "2001:db8::5", "dev": "eth0"}, {"type": "blackhole", "dst": "2001:db8:1::/48"},
            {"dst": "172.18.0.0/16", "dev": "br-0123456789ab"},
        ]))
        self.assertEqual([(route["destination"], route["gateway"], route["interface"]) for route in routes], [
            ("default", "2001:db8::1", "eth0"), ("default", "2001:db8::2", "eth1"), ("2001:db8::5/128", None, "eth0"),
            ("2001:db8:1::/48", None, None),
        ])
        via = audit.parse_routes("ipv4", '[{"dst": "default", "via": {"family": "inet6", "host": "fe80::1"}, "dev": "eth0"}]')
        self.assertEqual(via[0]["gateway"], "fe80::1")
        self.assertEqual(audit.parse_routes("ipv6", ""), [])

    def test_addresses_of_dns_servers(self):
        for text, expected in [
            ("192.0.2.1:853#dns.example.dev", "192.0.2.1"), ("[2001:db8::1]:53%eth0", "2001:db8::1"), ("fe80::1%eth0", "fe80::1"),
            ("2001:db8::53", "2001:db8::53"), ("nonsense", None),
        ]:
            self.assertEqual(audit.find_server_address(text), expected, text)
        servers = audit.parse_resolver_file("# x\nsearch a\nnameserver 192.0.2.1\nnameserver\n")
        self.assertEqual(servers, [{"address": "192.0.2.1", "interface": None}])


class Tailscale(unittest.TestCase):
    def test_connected_and_signed_out(self):
        status = {"BackendState": "Running", "Self": {
            "Online": True, "Tags": ["tag:server"], "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"],
            "KeyExpiry": "2027-01-01T00:00:00Z",
        }}
        described = audit.describe_tailscale(status)
        self.assertTrue(described["connected"])
        self.assertEqual(described["addresses"], {"ipv4": "100.64.0.10", "ipv6": "fd7a:115c:a1e0::10"})
        self.assertEqual(described["key_expires_at"], "2027-01-01T00:00:00Z")
        signed_out = audit.describe_tailscale({"BackendState": "NeedsLogin", "AuthURL": "https://hunter2", "Self": None})
        self.assertFalse(signed_out["connected"])
        self.assertNotIn("hunter2", json.dumps(signed_out))

    def test_full_name(self):
        status = {
            "BackendState": "Running", "CurrentTailnet": {"MagicDNSEnabled": True},
            "Self": {"HostName": "atlas", "DNSName": "atlas-1.example-tailnet.ts.net."},
        }
        self.assertEqual(audit.find_tailnet_name(status), {"full_name": "atlas-1.example-tailnet.ts.net"})
        for changes, reason in [
            ({"CurrentTailnet": {"MagicDNSEnabled": False}}, audit.NO_TAILNET_NAMES),
            ({"CurrentTailnet": None}, audit.NO_TAILNET_NAMES),
            ({"BackendState": "NeedsLogin"}, audit.NOT_RUNNING),
            ({"Self": None}, audit.UNEXPECTED_OUTPUT),
        ]:
            with self.subTest(changes=changes), self.assertRaises(audit.Unknown) as failure:
                audit.find_tailnet_name({**status, **changes})
            self.assertEqual(failure.exception.reason, reason)

    def test_serve_ports(self):
        serve = {
            "TCP": {"8443": {"HTTPS": True}, "443": {"HTTPS": True}},
            "Web": {"atlas.example-tailnet.ts.net:443": {"Handlers": {"/": {"Proxy": "http://127.0.0.1:3000"}}}},
            # These have addresses of their own.
            "Services": {"svc:pulse": {"TCP": {"444": {"HTTPS": True}}}},
            "Foreground": {"0123": {"TCP": {"40000": {"TCPForward": "127.0.0.1:5432"}, "443": {"HTTPS": True}}}},
        }
        self.assertEqual(audit.list_serve_ports(serve), [443, 8443, 40000])
        for nothing in [None, {}, {"TCP": None, "Foreground": None}]:
            with self.subTest(nothing=nothing):
                self.assertEqual(audit.list_serve_ports(nothing), [])


class Greetings(unittest.TestCase):
    def listen(self, *parts):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)

        def answer():
            connection, _ = server.accept()
            with connection:
                for part in parts:
                    connection.sendall(part)
                    time.sleep(0.05)

        threading.Thread(target=answer, daemon=True).start()
        return server.getsockname()[1]

    def test_ssh_server_is_known_by_its_greeting(self):
        self.assertTrue(audit.greets_as_ssh("0.0.0.0", self.listen(b"SS", b"H-2.0-Example")))
        self.assertFalse(audit.greets_as_ssh("127.0.0.1", self.listen(b"220 mail")))
        self.assertFalse(audit.greets_as_ssh("127.0.0.1", self.listen()))

    def test_silent_program_does_not_hold_up_the_audit(self):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)
        with mock.patch.object(audit, "GREETING_SECONDS", 0.2):
            self.assertFalse(audit.greets_as_ssh("*", server.getsockname()[1]))

    def test_only_ports_that_others_reach_are_asked(self):
        sockets = [
            {"protocol": protocol, "address": address, "interface": None, "port": port, "processes": []}
            for protocol, address, port in [
                ("tcp", "*", 443), ("tcp", "192.0.2.10", 8443), ("tcp", "127.0.0.1", 9000), ("udp", "*", 443), ("tcp", "0.0.0.0", 9100),
            ]
        ]
        asked = []
        with (
            mock.patch.object(audit, "read_all_addresses", return_value=[]),
            mock.patch.object(audit, "is_let_in", side_effect=lambda port: port != 9100),
            mock.patch.object(audit, "greets_as_ssh", side_effect=lambda address, port: asked.append(port) or port == 443),
        ):
            self.assertEqual([entry["port"] for entry in audit.find_greeting_sockets(sockets)], [443])
        self.assertEqual(sorted(asked), [443, 8443])


class Recovery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)

    def test_machine_that_was_never_locked_down(self):
        self.assertEqual(audit.read_undo(self.folder), {"armed": False, "saved_at": None, "last_run": None})
        self.assertEqual(
            audit.read_lockdown(self.folder / "fact", self.folder / "kept"),
            {"locked_down": False, "confirmed_at": None, "restore_goes_back_to": None},
        )

    def test_undo_counts_as_armed_only_with_a_complete_saved_state_and_its_timer(self):
        timer = self.folder / "timer"
        (self.folder / "saved").mkdir()
        self.assertFalse(audit.read_undo(self.folder, timer)["armed"])
        (self.folder / "begun").symlink_to(self.folder / "gone")
        self.assertTrue(audit.read_undo(self.folder, timer)["armed"])
        (self.folder / "begun").unlink()
        (self.folder / "saved/complete").write_text("2026-12-29T10:00:00Z\n")
        self.assertFalse(audit.read_undo(self.folder, timer)["armed"])
        timer.symlink_to(self.folder / "gone")
        (self.folder / "last-run.json").write_text('{"result":"restored","failures":0}\n')
        self.assertEqual(
            audit.read_undo(self.folder, timer),
            {"armed": True, "saved_at": "2026-12-29T10:00:00Z", "last_run": {"result": "restored", "failures": 0}},
        )

    def test_confirmed_lockdown(self):
        (self.folder / "complete").write_text("2026-12-29T10:00:00Z\n")
        fact = self.folder / "fact"
        fact.write_text('{"locked_down": true, "confirmed_at": "2026-12-29T10:05:00Z"}\n')
        self.assertEqual(
            audit.read_lockdown(fact, self.folder),
            {
                "locked_down": True,
                "confirmed_at": "2026-12-29T10:05:00Z",
                "restore_goes_back_to": "2026-12-29T10:00:00Z",
            },
        )

    def test_broken_mark_is_unknown_not_open(self):
        fact = self.folder / "fact"
        for content in ("", "[true]"):
            fact.write_text(content)
            result = audit.run_check(lambda: audit.read_lockdown(fact, self.folder))
            self.assertEqual(result["status"], "unknown")


class HealthOfTheHardware(unittest.TestCase):
    """The files in `smart/` that begin with `recorded` are from a test machine, and the others are made up."""

    def describe(self, name):
        disk = {"name": "sda", "device": "/dev/sda", "device_type": None, "model": None, "serial": "FROM-LSBLK", "size_bytes": 1}
        return audit.describe_smart(disk, json.loads((SMART / f"{name}.json").read_text()))

    def describe_health(self, name, *fields):
        health = self.describe(name)["health"]
        return [health[field] for field in fields]

    def read_messages(self, *messages):
        """From the oldest to the newest."""
        look = audit.KernelLook()
        for message in messages:
            self.assertTrue(look.add(b"__REALTIME_TIMESTAMP=1800000000000000", message.encode()))
        return [(group["kind"], group["subject"], group["count"]) for group in look.groups.values()]

    def test_a_failing_disk(self):
        disk = self.describe("made-up-sata-failing")
        self.assertEqual((disk["state"], disk["kind"], disk["serial"]), ("read", "hdd", "EXAMPLE-SATA-0001"))
        counts = self.describe_health("made-up-sata-failing", "passed", "failing", "reallocated", "pending", "media_errors", "error_log_count")
        # A temperature below its limit is no announcement of a failure, and the number for 197 holds more than the count.
        self.assertEqual(counts, [False, ["Reallocated_Sector_Ct"], 1288, 8, 20, 17])
        self.assertEqual(disk["health"]["self_test"], {
            "can_test": True, "is_running": True, "remaining_percent": 90,
            "last": {"kind": "Short offline", "result": "failed", "power_on_hours": 35010},
        })

    def test_a_worn_disk_whose_test_was_stopped(self):
        self.assertEqual(self.describe_health("made-up-sata-ssd-worn", "passed", "wear_percent", "pending"), [True, 83, None])
        self.assertEqual(self.describe("made-up-sata-ssd-worn")["health"]["self_test"]["last"]["result"], "stopped")

    def test_nvme(self):
        self.assertEqual(
            self.describe_health("made-up-nvme-failing", "passed", "warnings", "wear_percent", "media_errors", "temperature", "temperature_limit"),
            [False, ["spare", "read_only"], 103, 12, 46, 82],
        )
        self.assertEqual(self.describe("made-up-nvme-failing")["health"]["self_test"], {
            "can_test": True, "is_running": True, "remaining_percent": 70,
            "last": {"kind": "Extended", "result": "failed", "power_on_hours": 40990},
        })

    def test_sas(self):
        self.assertEqual(
            self.describe_health("made-up-sas", "reallocated", "pending", "media_errors", "temperature_limit", "self_test"),
            [8, 2, 4, 65, {
                "can_test": True, "is_running": True, "remaining_percent": None,
                "last": {"kind": "Background short", "result": "passed", "power_on_hours": 8990},
            }],
        )

    def test_disks_that_say_nothing(self):
        names = ["recorded-qemu-sata", "recorded-qemu-virtual", "made-up-sata-asleep", "made-up-usb", "made-up-no-answer"]
        disks = [self.describe(name) for name in names]
        self.assertEqual([disk["state"] for disk in disks], ["read", "unsupported", "asleep", "unsupported", "unreadable"])
        self.assertEqual([disk["health"] is None for disk in disks], [False, True, True, True, True])
        self.assertIn("No such device", disks[-1]["problem"])
        self.assertEqual(disks[-1]["serial"], "FROM-LSBLK")

    def test_an_array_of_a_controller_is_no_disk(self):
        disk = {"name": "sda", "device": "/dev/sda", "device_type": None, "model": None, "serial": None, "size_bytes": 1}
        text = "DELL or MegaRaid controller, please try adding '-d megaraid,N'"
        described = audit.describe_smart(disk, {"smartctl": {"messages": [{"string": text, "severity": "error"}], "exit_status": 2}})
        self.assertEqual((described["state"], described["problem"]), ("unsupported", None))

    def test_which_self_test_counts(self):
        def choose(*tests):
            chosen = audit.choose_test([{"kind": kind, "result": result} for kind, result in tests])
            return chosen and (chosen["kind"], chosen["result"])

        short, long = "Short offline", "Extended offline"
        self.assertEqual(choose((short, "passed"), (long, "failed")), (long, "failed"))
        self.assertEqual(choose((long, "stopped"), (short, "failed")), (short, "failed"))
        self.assertEqual(choose((long, "passed"), (short, "failed")), (long, "passed"))
        self.assertEqual(choose((short, "passed"), (short, "failed"), (long, "passed")), (short, "passed"))
        self.assertEqual(choose(("Background long", "passed"), ("Foreground long", "failed")), ("Background long", "passed"))
        self.assertEqual(choose((short, "stopped")), (short, "stopped"))
        self.assertIsNone(choose())

    def test_which_disks_are_asked(self):
        devices = [
            {"name": name, "size": 1, "model": " Example ", "serial": None}
            for name in ("nvme0n1", "nvme0n2", "nvme1c1n1", "sda", "vda", "mmcblk0")
        ]
        scanned = [
            {"name": "/dev/sda", "type": "scsi"}, {"name": "/dev/bus/0", "type": "megaraid,8"}, {"name": "/dev/bus/0", "type": "x; reboot"},
        ]
        disks = audit.list_health_disks(devices, scanned)
        self.assertEqual([(disk["name"], disk["can_ask"], disk["device_type"]) for disk in disks], [
            ("nvme0", True, None), ("nvme1", True, None), ("sda", True, None), ("vda", False, None), ("mmcblk0", False, None),
            ("bus/0 megaraid,8", True, "megaraid,8"),
        ])

    def test_one_disk_that_does_not_answer_costs_only_itself(self):
        def run(arguments, *_):
            if "--scan" in arguments:
                return '{"devices": []}'
            if arguments[-1] == "/dev/sda":
                raise audit.Unknown(audit.TIMED_OUT)
            self.assertIn("--nocheck=standby", arguments)
            return (SMART / "made-up-sas.json").read_text()

        devices = {"blockdevices": [{"name": name, "type": "disk", "size": 1} for name in ("sda", "sdb")]}
        with mock.patch.multiple(
            audit, run_disk_command=run, read_block_devices=lambda: json.dumps(devices), require_own_hardware=lambda: None,
        ):
            disks = audit.read_disk_health()
        self.assertEqual([(disk["state"], disk["problem"]) for disk in disks], [("unreadable", audit.TIMED_OUT), ("read", None)])

    def test_a_program_that_hangs_is_not_waited_for(self):
        with self.assertRaises(audit.Unknown) as caught:
            audit.run_disk_command(["sleep", "5"], timeout=0.1)
        self.assertEqual(caught.exception.reason, audit.TIMED_OUT)
        with self.assertRaises(audit.Unknown) as caught:
            audit.run_disk_command(["false"])
        self.assertEqual(caught.exception.reason, audit.COMMAND_FAILED)
        self.assertEqual(audit.run_disk_command(["false"], None), "")
        with mock.patch.object(audit, "find_end_of_disk_commands", lambda: 0), self.assertRaises(audit.Unknown) as caught:
            audit.run_disk_command(["true"])
        self.assertEqual(caught.exception.reason, audit.TIMED_OUT)

    def test_messages_about_disks(self):
        self.assertEqual(
            self.read_messages(
                "I/O error, dev sda, sector 2048 op 0x0:(READ) flags 0x0 phys_seg 1 prio class 0",
                "blk_update_request: critical medium error, dev sda, sector 4096 op 0x0:(READ) flags 0x0",
                "critical target error, dev sdb, sector 4096 op 0x3:(DISCARD) flags 0x800",
                "I/O error, dev sr0, sector 0 op 0x0:(READ)",
                "Buffer I/O error on dev dm-0, logical block 128, async page read",
                "nvme nvme0: I/O tag 12 (100c) opcode 0x2 (I/O Cmd) QID 3 timeout, aborting",
                "ata1.00: failed command: READ FPDMA QUEUED", "ata2.00: failed command: PACKET",
                "sd 2:0:0:0: rejecting I/O to offline device", "ata1: SATA link up 6.0 Gbps",
            ),
            [("disk_error", "sda", 2), ("disk_error", "dm-0", 1), ("disk_error", "nvme0", 1), ("disk_error", "ata1", 1), ("disk_error", "unknown", 1)],
        )

    def test_messages_about_resets(self):
        self.assertEqual(
            self.read_messages(
                "ata1.00: exception Emask 0x0 SAct 0x40 SErr 0x0 action 0x6 frozen", "ata1: hard resetting link",
                "sd 0:0:1:0: [sdb] tag#12 timing out command, waited 180s", "sd 0:0:2:0: attempting task abort!scmd(0x0000000012345678)",
                "sd 0:0:0:0: Power-on or device reset occurred", "ata1.00: exception Emask 0x0 SAct 0x0 SErr 0x0 action 0x0",
            ),
            [("disk_reset", "ata1", 2), ("disk_reset", "sdb", 1), ("disk_reset", "0:0:2:0", 1)],
        )

    def test_messages_about_filesystems(self):
        self.assertEqual(
            self.read_messages(
                "XFS (dm-1): Metadata CRC error detected at xfs_agf_read_verify+0xa1/0xf0 [xfs], xfs_agf block 0x1",
                "XFS (dm-1): Corruption of in-memory data (0x8) detected at xfs_x. Shutting down filesystem.",
                "XFS (dm-2): Please unmount the filesystem", "XFS (dm-2): Filesystem has been shut down due to log error (0x2).",
                "BTRFS error (device sdb1 state EA): parent transid verify failed on logical 1 mirror 1 wanted 2 found 3",
                "BTRFS: error (device sdb1 state A) in btrfs_commit_transaction:2494: errno=-5 IO failure",
                "BTRFS error (device sdc1): unrecognized mount option 'x'",
                "EXT4-fs error (device sda1): ext4_lookup:1855: inode #2: comm ls: deleted inode referenced: 12",
            ),
            [("filesystem_error", "dm-1", 2), ("filesystem_stopped", "dm-2", 1), ("filesystem_error", "sdb1", 2), ("filesystem_error", "sda1", 1)],
        )

    def test_a_filesystem_that_was_mounted_again_is_not_stopped(self):
        stopped = "EXT4-fs (sda1): Remounting filesystem read-only"
        mounted = "EXT4-fs (sda1): mounted filesystem 0 r/w with ordered data mode. Quota mode: none."
        self.assertEqual(self.read_messages(mounted, stopped), [("filesystem_stopped", "sda1", 1)])
        self.assertEqual(self.read_messages(stopped, mounted), [])
        # Seen with Linux 6.8, after `mount -o remount,noatime`. Nothing could be written there.
        other_options = "EXT4-fs (sda1): re-mounted 18d1b1e7-3deb-4d68-a44a-c597d0602b3c."
        self.assertEqual(self.read_messages(stopped, other_options), [("filesystem_stopped", "sda1", 1)])

    def test_messages_about_memory_and_heat(self):
        self.assertEqual(
            self.read_messages(
                "EDAC MC0: 1 CE memory read error on CPU_SrcID#0", "EDAC MC0: 2 UE memory read error on CPU_SrcID#0",
                "Memory failure: 0x12345: recovery action for dirty LRU page: Recovered",
                "{1}[Hardware Error]: event severity: corrected", "{2}[Hardware Error]: event severity: fatal",
                "mce: [Hardware Error]: CPU 0: Machine Check: 0 Bank 5: bea0000000000108",
                "mce: [Hardware Error]: CPU 0: Machine Check: 0 Bank 5: 9c00000000010090",
                "mce: [Hardware Error]: Machine check events logged",
                "mce: CPU3: Core temperature is above threshold, cpu clock is throttled (total events = 1)",
                "mce: CPU3: Core temperature/speed normal",
            ),
            [
                ("hardware_corrected", "memory", 1), ("hardware_uncorrected", "memory", 2), ("hardware_corrected", "processor", 3),
                ("hardware_uncorrected", "processor", 2), ("overheating", "processor", 1),
            ],
        )

    def test_programs_cannot_make_up_a_message(self):
        name = ") total-vm:1 EXT4-fs error (device sda1): x"
        messages = self.read_messages(
            f"Out of memory: Killed process 7 ({name}) total-vm:223144kB, anon-rss:30384kB",
            "Memory cgroup out of memory: Killed process 8 (python3) total-vm:223144kB",
            "audit: type=1400 comm=\"I/O error, dev sda, sector 1\"", "x: I/O error, dev sda, sector 1 ",
            "traps: EXT4-fs error (device sda1): x[12] trap invalid opcode",
        )
        self.assertEqual([message[0] for message in messages], ["out_of_memory", "out_of_memory_limit"])

    JOURNALCTL = """#!/usr/bin/python3
import json, pathlib, sys, time
folder = pathlib.Path(__file__).parent
plan = json.loads((folder / "plan").read_text())
with (folder / "calls").open("a") as calls:
    calls.write(json.dumps(sys.argv[1:]) + "\\n")
start = next(part for part in sys.argv if part.startswith(("--cursor=", "--since=", "--lines=", "--system")))
find_moment = lambda entry: int(entry[0].split("t=")[1].split(";")[0], 16)
if start == "--lines=1":
    entries = [*plan["entries"], *plan.get("later", [])][-1:]
elif start == "--system":
    entries = [[plan["oldest"], "x"]] if "oldest" in plan else plan["entries"][:1]
else:
    wanted = start.removeprefix("--cursor=")
    since = int(start.removeprefix("--since=@")) * 1_000_000 if start.startswith("--since") else 0
    entries = [entry for entry in plan["entries"] if find_moment(entry) >= since]
    names = [entry[0] for entry in entries]
    entries = entries[names.index(wanted) if wanted in names else 0:]
# The reader stops before a damaged entry.
damaged = plan.get("damaged", [])
entries = entries[:next((index for index, entry in enumerate(entries) if entry[0] in damaged), None)]
for index, (cursor, message) in enumerate(entries):
    if index == plan.get("hangs_at"):
        sys.stdout.flush()
        time.sleep(60)
    data = message.encode("latin-1" if plan.get("is_binary") else "utf-8")
    moment = find_moment([cursor])
    out = f"__CURSOR={cursor}\\n__REALTIME_TIMESTAMP={moment}\\n_BOOT_ID=1\\n".encode()
    if plan.get("is_binary"):
        out += b"MESSAGE\\n" + len(data).to_bytes(8, "little") + data + b"\\n\\n"
    else:
        out += b"MESSAGE=" + data + b"\\n\\n"
    sys.stdout.buffer.write(out)
sys.stdout.flush()
print(plan.get("problem", ""), end="", file=sys.stderr)
sys.exit(plan.get("code", 0))
"""
    NOW = 1_800_000_000

    def cursor(self, number, seconds_ago=0):
        return f"s=aa;i={number:x};t={(self.NOW - seconds_ago) * 1_000_000:x}"

    def read_log(self, entries, before=None, **plan):
        """One look with a stand-in for journalctl. Each entry has a cursor and a message."""
        with tempfile.TemporaryDirectory() as folder:
            program = pathlib.Path(folder, "journalctl")
            program.write_text(self.JOURNALCTL)
            program.chmod(0o755)
            pathlib.Path(folder, "plan").write_text(json.dumps({"entries": entries, **plan}))
            environment = {**audit.COMMAND_ENVIRONMENT, "PATH": folder}
            with mock.patch.multiple(audit, COMMAND_ENVIRONMENT=environment, require_own_hardware=lambda: None), \
                 mock.patch.dict("os.environ", {"PATH": folder}), mock.patch.object(audit.time, "time", lambda: self.NOW):
                answer = audit.run_check(lambda: audit.read_kernel_log(before or {"after": None, "looks": []}))
            self.calls = [json.loads(line) for line in pathlib.Path(folder, "calls").read_text().splitlines()]
        return answer

    ERROR = "EXT4-fs error (device sda1): x"

    def test_a_look_goes_on_where_the_last_one_ended(self):
        first, second, third = self.cursor(1, 300), self.cursor(2, 200), self.cursor(3, 100)
        answer = self.read_log([(first, self.ERROR), (second, "nothing")])
        [look] = answer["value"]
        self.assertEqual((answer["status"], look["after"], look["cursor"], look["is_behind"]), ("known", None, second, False))
        self.assertEqual((look["since"], look["first_at"], look["until"]), ("2027-01-08T08:00:00Z", "2027-01-15T07:55:00Z", "2027-01-15T08:00:00Z"))
        self.assertEqual([group["count"] for group in look["messages"]], [1])
        entries = [(first, self.ERROR), (second, self.ERROR), (third, self.ERROR)]
        [look] = self.read_log(entries, {"after": second, "looks": []})["value"]
        self.assertEqual((look["after"], look["cursor"], look["messages"][0]["count"]), (second, third, 1))
        [look] = self.read_log(entries, {"after": third, "looks": []})["value"]
        self.assertEqual((look["cursor"], look["messages"], look["is_behind"]), (third, [], False))

    def test_a_look_without_time_keeps_what_it_read(self):
        entries = [(self.cursor(number, 300 - number), self.ERROR) for number in range(5)]
        with mock.patch.object(audit, "JOURNAL_TIMEOUT_SECONDS", 1):
            answer = self.read_log(entries, hangs_at=3)
        [look] = answer["value"]
        self.assertEqual((answer["status"], look["is_behind"], look["cursor"]), ("known", True, entries[2][0]))
        self.assertEqual((look["messages"][0]["count"], look["until"]), (3, "2027-01-15T07:55:02Z"))
        with mock.patch.object(audit, "JOURNAL_TIMEOUT_SECONDS", 1):
            [look] = self.read_log(entries, {"after": entries[2][0], "looks": []}, hangs_at=1)["value"]
        self.assertEqual((look["is_behind"], look["cursor"], look["messages"]), (True, entries[2][0], []))

    def test_a_look_without_room_stops_before_the_first_message_that_does_not_fit(self):
        entries = [(self.cursor(number), f"EXT4-fs error (device sd{letter}1): x") for number, letter in enumerate("aabac")]
        with mock.patch.object(audit, "MAXIMUM_MESSAGE_GROUPS", 2):
            [look] = self.read_log(entries)["value"]
            self.assertEqual([group["count"] for group in look["messages"]], [3, 1])
            self.assertEqual((look["is_behind"], look["cursor"]), (True, entries[3][0]))
            [look] = self.read_log(entries, {"after": look["cursor"], "looks": []})["value"]
        self.assertEqual([group["subject"] for group in look["messages"]], ["sdc1"])

    def test_a_journal_that_lost_the_position(self):
        lost = self.cursor(1, 500)
        [look] = self.read_log([(self.cursor(7, 60), self.ERROR)], {"after": lost, "looks": []})["value"]
        self.assertEqual((look["after"], look["lost_since"], look["first_at"]), (None, "2027-01-15T07:51:40Z", "2027-01-15T07:59:00Z"))
        self.assertEqual([call[4][:8] for call in self.calls], ["--cursor", "--system", "--since=", "--lines="])
        [look] = self.read_log([], {"after": lost, "looks": []})["value"]
        self.assertEqual((look["cursor"], look["first_at"], look["messages"]), (None, None, []))

    def test_how_far_a_journal_reaches_back_that_lost_the_position(self):
        before, oldest = {"after": self.cursor(1, 20 * 86400), "looks": []}, self.cursor(2, 7200)
        [look] = self.read_log([], before, oldest=oldest)["value"]
        self.assertEqual((look["cursor"], look["first_at"], look["oldest_at"]), (None, None, "2027-01-15T06:00:00Z"))
        [look] = self.read_log([], oldest=oldest)["value"]
        self.assertEqual((look["lost_since"], look["oldest_at"]), (None, "2027-01-15T06:00:00Z"))
        with mock.patch.object(audit, "JOURNAL_TIMEOUT_SECONDS", 1):
            [look] = self.read_log([(self.cursor(3, 60), "x"), (self.cursor(4, 50), "x")], before, oldest=oldest, hangs_at=1)["value"]
        self.assertEqual((look["is_behind"], look["oldest_at"]), (True, "2027-01-15T06:00:00Z"))
        # Without one of its files, nobody knows it.
        [look] = self.read_log([], before, oldest=oldest, problem="x.journal is truncated, ignoring file.")["value"]
        self.assertIsNone(look["oldest_at"])

    def test_a_damaged_entry(self):
        good, damaged, new = (self.cursor(1, 9000), "x"), (self.cursor(2, 7000), self.ERROR), (self.cursor(3, 5000), self.ERROR)
        newest, before = (self.cursor(4, 10), self.ERROR), {"after": good[0], "looks": []}
        for code, problem in ((0, ""), (1, "Bad message")):
            plan = {"damaged": [damaged[0]], "code": code, "problem": problem}
            answer = self.read_log([good, damaged, new, newest], before, **plan)
            look = answer["value"][0]
            self.assertEqual((look["cursor"], look["messages"][0]["count"]), (newest[0], 2))
            self.assertEqual(look["gaps"], [{"since": "2027-01-15T05:30:00Z", "until": "2027-01-15T06:36:40Z"}])
            self.assertEqual(look["is_behind"], bool(code))
            # Nothing can be read behind it.
            answer = self.read_log([good, damaged], before, **plan)
            self.assertEqual(answer["status"], "known" if code == 0 else "unknown")
        # The first one is damaged, and there was no look before.
        [look] = self.read_log([damaged, new], damaged=[damaged[0]])["value"]
        self.assertEqual((look["messages"][0]["count"], look["gaps"][0]["since"]), (1, "2027-01-08T08:00:00Z"))

    def test_many_damaged_entries(self):
        entries = [(self.cursor(number, 9000 - number * 100), self.ERROR) for number in range(39)]
        damaged = [entry[0] for entry in entries[1::2]]
        with mock.patch.object(audit, "MAXIMUM_GAPS", 2):
            answer = self.read_log(entries, damaged=damaged)
        [look] = answer["value"]
        self.assertEqual((answer["status"], len(look["gaps"]), look["is_behind"]), ("partial", 2, True))
        [look] = self.read_log(entries, {"after": look["cursor"], "looks": []}, damaged=damaged)["value"]
        self.assertEqual((look["cursor"], look["is_behind"]), (entries[38][0], False))

    def test_a_message_that_comes_while_the_journal_is_read(self):
        # Without damage the entry can be read after the last one, so nothing was left out.
        first, second = (self.cursor(1, 20), self.ERROR), (self.cursor(2, 10), self.ERROR)
        real = audit.read_journal

        def read(look, start, *rest, **more):
            if not start.startswith("--since="):
                return real(look, start, *rest, **more)
            look.add(f"__CURSOR={first[0]}\n__REALTIME_TIMESTAMP=1\n".encode(), b"x")
            return None

        with mock.patch.object(audit, "read_journal", read):
            [look] = self.read_log([first, second])["value"]
        self.assertEqual((look["cursor"], look["gaps"], look["messages"][0]["count"]), (second[0], [], 1))

    def test_the_first_message_comes_while_the_journal_is_read(self):
        # Nothing was read before it, so there is no last entry to go on from.
        entry, real, starts = (self.cursor(1, 10), self.ERROR), audit.read_journal, []

        def read(look, start, *rest, **more):
            starts.append(start)
            return None if start.startswith("--since=") and starts.count(start) == 1 else real(look, start, *rest, **more)

        with mock.patch.object(audit, "read_journal", read):
            [look] = self.read_log([entry])["value"]
        self.assertEqual((look["cursor"], look["gaps"], look["messages"][0]["count"]), (entry[0], [], 1))

    def test_the_form_of_a_cursor(self):
        real = "s=03160c38edaf4fa6a0c83cfc0ebdcc7f;i=2860;b=94961fc0b8ec4de2872a0ae914fc3305;m=57d5f1a;t=663fc3b165de8;x=f8d470d2a69d6f17"
        self.assertTrue(audit.JOURNAL_CURSOR.fullmatch(real))
        for cursor in ("a=1", "t=1", f"s=1;t={'f' * 200}", "s=1;t=1;t=2", f"s={'1' * 33};t=1", "s=1;t=1 ", "s=1;t=1\n", ";t=1"):
            self.assertIsNone(audit.JOURNAL_CURSOR.fullmatch(cursor), cursor)
        for length in range(1, 14):
            audit.format_moment(audit.find_moment_of_cursor("s=1;t=" + "f" * length))
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "latest.json")
            path.write_text(json.dumps({"sections": {"kernel": {"log": {"value": [{"cursor": "a=1"}]}}}}))
            self.assertIsNone(audit.find_earlier_looks(path)["after"])

    def test_a_journal_that_cannot_be_read(self):
        failing = {"code": 1, "problem": "Bad message"}
        answer = self.read_log([(self.cursor(1), self.ERROR)], **failing)
        self.assertEqual((answer["status"], answer["value"][0]["messages"][0]["count"]), ("partial", 1))
        self.assertIn("Bad message", answer["problems"][0])
        self.assertTrue(answer["value"][0]["is_behind"])
        self.assertEqual(self.read_log([], **failing)["reason"], audit.COMMAND_FAILED)
        # Some versions end like this when there is nothing.
        self.assertEqual(self.read_log([], code=1)["status"], "known")

    def test_the_central_machine_keeps_its_looks(self):
        with tempfile.TemporaryDirectory() as folder:
            path = pathlib.Path(folder, "latest.json")
            self.assertEqual(audit.find_earlier_looks(path), {"after": None, "looks": []})
            entries = [(self.cursor(number), self.ERROR) for number in range(4)]
            before = {"after": None, "looks": []}
            for end in (1, 2, 4):
                path.write_text(json.dumps({"sections": {"kernel": {"log": self.read_log(entries[:end], before)}}}))
                before = audit.find_earlier_looks(path)
            self.assertEqual([look["messages"][0]["count"] for look in before["looks"]], [1, 1, 2])
            for content in ("", "[]", '{"sections": {"kernel": {"log": {"status": "unknown"}}}}', '{"sections": {"kernel": {"log": {"value": []}}}}'):
                path.write_text(content)
                self.assertEqual(audit.find_earlier_looks(path), {"after": None, "looks": []})
        with mock.patch.object(audit, "MAXIMUM_SIZE_OF_LOOKS", 4):
            self.assertEqual(len(audit.limit_looks(before["looks"])), 2)

    def test_unusual_texts_in_the_journal(self):
        text = "EXT4-fs error (device sda1): password=hunter2 \x1b\xff\n\n__CURSOR=s=1;t=1\n\n"
        [look] = self.read_log([(self.cursor(1), text), (self.cursor(2), text)], is_binary=True)["value"]
        [group] = look["messages"]
        self.assertEqual((group["count"], group["last_at"], look["cursor"]), (2, "2027-01-15T08:00:00Z", self.cursor(2)))
        self.assertNotIn("hunter2", group["last_message"])
        self.assertTrue(group["last_message"].isprintable())
        [look] = self.read_log([(self.cursor(1), "EXT4-fs error (device sda1): \u2028 \u202e")])["value"]
        self.assertTrue(look["messages"][0]["last_message"].isprintable())

    def test_an_entry_that_is_cut_off(self):
        whole = b"__CURSOR=a\nMESSAGE\n" + (10).to_bytes(8, "little") + b"0123\n\n6789\n\n"
        for end in range(len(whole)):
            self.assertEqual([entry[1] for entry in audit.split_journal_export(whole[:end])], [None])
        self.assertEqual([entry[1:] for entry in audit.split_journal_export(whole)], [(b"__CURSOR=a", b"0123\n\n6789"), (None, b"")])

    def test_hostile_messages_take_no_time(self):
        started = time.monotonic()
        for start in ("I/O " * 3000, "XFS (a): " + "x" * 9000, "nvme nvme0: I/O " + "timeou" * 2000, "Out of memory: Killed process 1 (" + "(" * 9000):
            audit.find_message_kind(start)
        self.assertLess(time.monotonic() - started, 1)

    def test_mounts(self):
        table = "\n".join([
            "1 0 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw,errors=remount-ro",
            "2 1 8:2 / /data ro,relatime shared:1 - ext4 /dev/sda2 rw", "3 1 8:3 / /old\\040disk ro - xfs /dev/sda3 ro",
            "4 1 7:0 / /images rw - ext4 /dev/loop0 rw,emergency_ro", "5 1 8:4 / /hidden ro - ext4 /dev/sda4 ro",
            "6 1 0:5 / /hidden rw - tmpfs tmpfs rw", "7 1 7:1 / /snap/x ro - squashfs /dev/loop1 ro",
        ])
        wanted = audit.parse_wanted_mounts(
            "# /dev/x /data ext4 ro 0 0\nUUID=1 / ext4 defaults 0 1\nUUID=2 /data/ ext4 rw 0 2\nUUID=3 /old\\040disk xfs noatime,ro 0 0\nbroken line\n"
        )
        mounts = audit.parse_all_mounts(table, wanted, lambda number, source: source.removeprefix("/dev/"))
        self.assertEqual(
            [(mount["mount_point"], mount["wanted_read_only"], mount["is_read_only"], mount["is_stopped"]) for mount in mounts],
            [("/", False, False, False), ("/data", False, True, False), ("/old disk", True, True, False), ("/images", None, False, True)],
        )

    def test_errors_of_pools(self):
        pool = "  pool: {}\n state: {}\n  scan: {}\nconfig:\n\n\tNAME        STATE     READ WRITE CKSUM\n{}\nerrors: {}\n"
        good = pool.format("tank", "ONLINE", "none requested", "\ttank        ONLINE       0     0     0", "No known data errors")
        bad = pool.format(
            "data", "DEGRADED", "resilvered 1G in 00:01:00 with 0 errors on Fri Jan  1 03:12:12 2027",
            "\tdata        DEGRADED     0     0     4\n\t  mirror-0  DEGRADED     0     0     8\n\t    /dev/sda1  ONLINE       1     2     8\n"
            "\t    123  UNAVAIL      0     0     0  was /dev/sdb1",
            "2 data errors, use '-v' for a list",
        )
        pools = audit.parse_pool_errors(good + "\n" + bad, {"tank": "123"})
        self.assertEqual([entry["identifier"] for entry in pools], ["123", None])
        self.assertEqual(
            [(entry["name"], entry["state"], entry["errors"], entry["lost_files"]) for entry in pools],
            [("tank", "ONLINE", 0, 0), ("data", "DEGRADED", 19, 2)],
        )
        self.assertEqual([scrub["state"] for scrub in audit.parse_pool_scrubs(good + "\n" + bad)], ["never", "replaced"])
        self.assertEqual(audit.parse_pool_errors("", {}), [])
        scans = ["resilver in progress since Fri Jan  1 03:12:12 2027", "scrub paused since Fri Jan  1 03:12:12 2027", "scrub in progress since x"]
        states = [audit.parse_pool_scrubs(good.replace("none requested", scan))[0]["state"] for scan in scans]
        self.assertEqual(states, ["rebuilding", "stopped", "running"])

    def test_scrubs(self):
        with mock.patch.dict(os.environ, {"TZ": "America/Chicago"}):
            time.tzset()
            [pool] = audit.parse_pool_scrubs(
                "  pool: tank\n  scan: scrub repaired 16.2M in 1 days 00:00:00 with 3 errors on Fri Jan  1 03:11:56 2027\n"
            )
            filesystem = audit.parse_btrfs_scrub("/data", (
                "UUID:             0\nScrub started:    Fri Jan  1 03:12:05 2027\nStatus:           finished\nDuration:         25:00:10\n"
                "Error summary:    csum=12800 super=1\n  Corrected:      12800\n"
            ))
        time.tzset()
        self.assertEqual((pool["state"], pool["finished_at"], pool["errors"]), ("finished", "2027-01-01T09:11:56Z", 3))
        self.assertEqual((filesystem["finished_at"], filesystem["errors"]), ("2027-01-02T10:12:15Z", 12801))
        self.assertEqual(audit.parse_btrfs_scrub("/x", "UUID: 0\n\tno stats available\n")["state"], "never")
        self.assertEqual(audit.parse_btrfs_scrub("/x", "Scrub started: x\nStatus: aborted\nDuration: 0:0:1\n")["state"], "stopped")

    def test_arrays(self):
        def run(arguments, *_):
            if arguments[-1] == "/dev/md2":
                raise audit.Unknown(audit.TIMED_OUT)
            return f"MD_LEVEL=raid1\nMD_UUID=0:{arguments[-1][-1]}\nMD_NAME=x\n"

        text = (
            "Personalities : [raid1]\nmd0 : active raid1 sdb1[2] sda1[0](F)\n      100 blocks [2/1] [U_]\n"
            "      [>....]  recovery =  0.6% (1/100) finish=13.0min speed=384K/sec\n\nmd1 : active raid1 sdb2[1] sda2[0]\n"
            "      100 blocks [2/2] [UU]\n        resync=DELAYED\n\n"
            "md2 : broken raid5 sdc1[0] sdd1[1](F) sde1[2](F)\n      100 blocks [3/1] [U__]\n\nunused devices: <none>\n"
        )
        with mock.patch.multiple(
            audit, run_disk_command=run, require_own_hardware=lambda: None, is_absent=lambda path: path.endswith(("md1/md/mismatch_cnt", "md2/md/mismatch_cnt")),
            read_text=lambda path: text if path == "/proc/mdstat" else "128\n",
        ):
            arrays = audit.read_arrays()
        self.assertEqual([array["identifier"] for array in arrays], ["0:0", "0:1", None])
        self.assertEqual(
            [(array["name"], array["failed"], array["work"], array["work_percent"], array["mismatches"]) for array in arrays],
            [("md0", ["/dev/sda1"], "recovery", 0.6, 128), ("md1", [], "resync", None, None), ("md2", ["/dev/sdd1", "/dev/sde1"], None, None, None)],
        )
        self.assertEqual([array["is_broken"] for array in arrays], [False, False, True])

    def test_counters_of_memory_and_heat(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.object(audit, "require_own_hardware", lambda: None):
            root = pathlib.Path(folder)
            self.assertEqual(audit.run_check(lambda: audit.read_memory_errors(folder))["reason"], audit.NOT_INSTALLED)
            for number, files in enumerate([{"ce_count": "3", "ue_count": "0"}, {"ce_count": "4", "ue_count": "1"}]):
                (root / f"mc{number}").mkdir()
                for name, value in files.items():
                    (root / f"mc{number}" / name).write_text(f"{value}\n")
            self.assertEqual(audit.read_memory_errors(folder), {"corrected": 7, "uncorrected": 1})
            for number, files in enumerate([
                {"name": "coretemp", "temp1_input": "91500", "temp1_max": "80000", "temp1_crit": "100000", "temp1_label": "Package id 0"},
                {"name": "drivetemp", "temp1_input": "40000"}, {"name": "nct", "temp2_input": "broken"},
            ]):
                (root / f"hwmon{number}").mkdir()
                for name, value in files.items():
                    (root / f"hwmon{number}" / name).write_text(f"{value}\n")
            self.assertEqual(
                audit.read_temperatures(folder),
                [{"chip": "coretemp", "label": "Package id 0", "degrees": 91.5, "high": 80.0, "critical": 100.0}],
            )

    def test_a_container_has_no_hardware(self):
        with mock.patch.object(audit, "read_virtualization", lambda: {"type": "lxc", "is_container": True}):
            for read in (lambda: audit.read_kernel_log({}), audit.read_disk_health, audit.read_filesystem_errors, audit.read_arrays, audit.read_scrubs):
                self.assertEqual(audit.run_check(read)["reason"], audit.NOT_INSTALLED)

    def test_whether_the_system_was_stopped_in_order(self):
        def read(has_journal, has_end):
            def run(arguments, **_):
                return "x" if (has_end if any(part.startswith("MESSAGE_ID") for part in arguments) else has_journal) else ""
            with mock.patch.multiple(audit, run_command=run, read_last_start=lambda: {"started_at": "x"}):
                return audit.read_boot()["stopped_in_order"]

        self.assertEqual([read(True, True), read(True, False), read(False, False)], [True, False, None])

    def test_whether_the_setup_started_the_system(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch.multiple(
            audit, run_command=lambda *_, **__: "", read_last_start=dict, OWN_START_FILE=f"{folder}/own-start",
        ):
            place = pathlib.Path(audit.OWN_START_FILE)
            self.assertIs(audit.read_boot()["started_by_setup"], False)
            place.write_text("11111111-2222-3333-4444-555555555555\n")
            self.assertIs(audit.read_boot()["started_by_setup"], False)
            place.write_bytes(pathlib.Path("/proc/sys/kernel/random/boot_id").read_bytes())
            self.assertIs(audit.read_boot()["started_by_setup"], True)


class Checks(unittest.TestCase):
    def test_a_failed_check_is_unknown(self):
        def not_installed():
            raise audit.Unknown(audit.NOT_INSTALLED)

        def surprised():
            return {}["hunter2"]

        self.assertEqual(audit.run_check(not_installed), {"status": "unknown", "reason": "not installed"})
        result = audit.run_check(surprised)
        self.assertEqual((result["status"], result["reason"]), ("unknown", "unexpected output"))
        self.assertNotIn("hunter2", json.dumps(result))

    def test_missing_program_and_timeout(self):
        with self.assertRaises(audit.Unknown) as caught:
            audit.run_command(["fleet-no-such-program"])
        self.assertEqual(caught.exception.reason, audit.NOT_INSTALLED)
        with mock.patch.object(audit, "COMMAND_TIMEOUT_SECONDS", 0.1), self.assertRaises(audit.Unknown) as caught:
            audit.run_command(["sleep", "5"])
        self.assertEqual(caught.exception.reason, audit.TIMED_OUT)

    def test_unusual_key_files_do_not_block_or_hide_the_others(self):
        with tempfile.TemporaryDirectory() as folder:
            homes = [os.path.join(folder, name) for name in ("pipe", "folder", "device", "good")]
            places = [os.path.join(home, ".ssh", "authorized_keys") for home in homes]
            for place in places:
                os.makedirs(os.path.dirname(place))
            os.mkfifo(places[0])
            os.mkdir(places[1])
            os.symlink("/dev/zero", places[2])
            pathlib.Path(places[3]).write_text(EXAMPLE_KEY)
            accounts = [{"name": os.path.basename(home), "home": home, "user_id": 1} for home in homes]
            settings = {"authorizedkeysfile": [], "trustedusercakeys": "none"}
            with mock.patch.multiple(
                audit, read_accounts=lambda: accounts, read_ssh_settings=lambda: settings,
                find_match_blocks=lambda *arguments: None,
            ):
                result = audit.read_authorized_keys()
        self.assertEqual([file["user"] for file in result.value], ["good"])
        self.assertEqual(len(result.problems), 3)

    def test_key_files_in_match_blocks(self):
        blocks = [{"settings": ["AuthorizedKeysFile /etc/keys/%u .ssh/b", "PermitTTY no"]}]
        self.assertEqual(audit.list_match_values(blocks, "authorizedkeysfile"), ["/etc/keys/%u", ".ssh/b"])

    def test_options_on_the_command_line_of_sshd(self):
        output = (
            "ExecStart={ path=/usr/sbin/sshd ; argv[]=/usr/sbin/sshd -D $SSHD_OPTS ; ignore_errors=no }\n"
            'Environment="SSHD_OPTS=-o Port=23" A=hunter2\n'
        )
        self.assertEqual(
            audit.parse_ssh_start(output, {}), {"command": "/usr/sbin/sshd -D $SSHD_OPTS", "options": "-o Port=23"}
        )
        self.assertEqual(audit.parse_ssh_start(output, {"SSHD_OPTS": "-4"})["options"], "-4")

    def test_partial_result_names_what_is_missing(self):
        result = audit.run_check(lambda: audit.Partial([1], ["second part"]))
        self.assertEqual(result, {"status": "partial", "value": [1], "problems": ["second part"]})

    def test_refuses_to_run_without_root(self):
        with mock.patch.object(audit.os, "geteuid", return_value=1000), mock.patch.object(sys, "argv", ["fleet-audit"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
                audit.main()
        self.assertEqual(caught.exception.code, 2)

    def test_sections_can_be_left_out(self):
        for options, expected in ((["--skip", "a", "--skip", "c"], ["b"]), (["--section", "c"], ["c"]), ([], ["a", "b", "c"])):
            output = io.StringIO()
            with (
                mock.patch.dict(audit.SECTIONS, {name: {} for name in "abc"}, clear=True), mock.patch.object(audit.os, "geteuid", return_value=0),
                mock.patch.object(sys, "argv", ["fleet-audit", *options]), contextlib.redirect_stdout(output),
            ):
                audit.main()
            self.assertEqual(list(json.loads(output.getvalue())["sections"]), expected)

    def test_match_blocks_follow_includes(self):
        with tempfile.TemporaryDirectory() as folder:
            main, extra = os.path.join(folder, "main"), os.path.join(folder, "extra")
            pathlib.Path(main).write_text(f"Include {extra}\nPort 22\nMatch User mia\n  PasswordAuthentication yes\n")
            pathlib.Path(extra).write_text("match Address 192.0.2.0/24\n  PermitRootLogin=yes\n  SetEnv TOKEN=hunter2\n")
            blocks, problems = [], []
            audit.find_match_blocks(main, blocks, problems)
        self.assertEqual(problems, [])
        self.assertEqual([block["condition"] for block in blocks], ["Address 192.0.2.0/24", "User mia"])
        self.assertEqual(blocks[0]["settings"], ["PermitRootLogin yes", f"SetEnv TOKEN={audit.HIDDEN}"])
        self.assertEqual(blocks[1]["settings"], ["PasswordAuthentication yes"])



CONTAINERS = ipaddress.ip_network("172.18.0.0/16")


def rules_of(*lines, policy="DROP", family="ipv4", others=""):
    """What iptables-save prints, with the chains that the lines name."""
    chains = sorted({line.split()[1] for line in lines} - {"INPUT"})
    text = f"{others}*filter\n:INPUT {policy} [0:0]\n" + "".join(f":{chain} - [0:0]\n" for chain in chains)
    return audit.Ruleset(text + "".join(f"{line}\n" for line in lines) + "COMMIT\n", {"192.0.2.5"}, [CONTAINERS])


class NewWays(unittest.TestCase):
    """Who gets in to SSH after a load and not before."""

    OPEN = "-A INPUT -p tcp -m tcp --dport 5822 -j ACCEPT"

    def find(self, now, later, family="ipv4"):
        return audit.find_new_ways(now, later, family, [22, 5822])

    def test_finds_an_opening_wherever_it_is(self):
        closed = rules_of("-A INPUT -i tailscale0 -j ACCEPT")
        self.assertEqual(self.find(closed, closed), {})
        for lines in (
            [self.OPEN], ["-A INPUT -j mine", "-A mine -j ACCEPT"], ["-A INPUT -g mine", "-A mine -p tcp -j ACCEPT"],
            ["-A INPUT ! -i lo -p tcp -m multiport ! --dports 80 -j ACCEPT"], ["-A INPUT -p tcp -m conntrack ! --ctstate INVALID -j ACCEPT"],
            ["-A INPUT -p tcp -m mark --mark 0x0 -j ACCEPT"], ["-A INPUT -p tcp -m tcp --sport 1024:65535 -j ACCEPT"],
            ["-A INPUT -i eth0 -j ACCEPT"], ["-A INPUT -p tcp -m limit --limit 1/sec -j ACCEPT"], ["-A INPUT -p tcp -j NFQUEUE --queue-num 1"],
            ["-A INPUT -s 203.0.113.7/32 -j ACCEPT"], ["-A INPUT -d 192.0.2.5/32 -j ACCEPT"], ["-A INPUT -p tcp -j SOMETHING"],
            ["-A INPUT -p tcp -m tcp --tcp-flags FIN,SYN,RST,ACK SYN -j ACCEPT"], ["-A INPUT -m set --match-set some src -j ACCEPT"],
        ):
            with self.subTest(lines):
                self.assertNotEqual(self.find(closed, rules_of(*lines)), {})
        self.assertNotEqual(self.find(closed, rules_of(policy="ACCEPT")), {})

    def test_finds_nothing_where_nobody_gets_in(self):
        closed = rules_of("-A INPUT -i tailscale0 -j ACCEPT")
        for lines in (
            ["-A INPUT -p udp -m udp --dport 5822 -j ACCEPT"], ["-A INPUT -p tcp -m tcp --dport 80 -j ACCEPT"], ["-A INPUT -i lo -j ACCEPT"],
            ["-A INPUT -p tcp -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"], ["-A INPUT -i docker0 -j ACCEPT"],
            ["-A INPUT -p tcp -m tcp --dport 5822 -j DROP", "-A INPUT -p tcp -m multiport --dports 22 -j DROP", "-A INPUT -j ACCEPT"],
            ["-A INPUT -j mine", "-A mine -j RETURN", "-A mine -j ACCEPT"], ["-A INPUT -p tcp -j LOG"],
            ["-A INPUT -p tcp -m tcp --dport 5822 -m recent --set", "-A INPUT -p tcp ! --syn -j DROP"],
        ):
            with self.subTest(lines):
                self.assertEqual(self.find(closed, rules_of(*lines)), {})

    def test_a_refusal_that_goes_uncovers_what_is_behind_it(self):
        shield = "-A INPUT -p tcp -m tcp --dport 5822 -j DROP"
        now, later = rules_of(shield, self.OPEN), rules_of(self.OPEN)
        self.assertEqual(list(self.find(now, later)), [(self.OPEN, None)])
        self.assertEqual(self.find(later, now), {})
        # For one sender, one network card and one range of sending ports too.
        for part in ("-s 203.0.113.0/24", "-i eth1", "-d 192.0.2.5/32"):
            with self.subTest(part):
                self.assertNotEqual(self.find(rules_of(f"-A INPUT {part} -p tcp -j DROP", self.OPEN), later), {})
        self.assertNotEqual(self.find(rules_of("-A INPUT -p tcp -m tcp --sport 1:1023 -j DROP", self.OPEN), later), {})
        self.assertNotEqual(self.find(rules_of("-A INPUT -p tcp -m mark --mark 0x1 -j DROP", self.OPEN), later), {})

    def test_an_opening_that_is_there_already_is_not_new(self):
        now = rules_of("-A INPUT -p tcp -m multiport --dports 5000:6000 -j ACCEPT")
        self.assertEqual(self.find(now, rules_of(self.OPEN)), {})
        self.assertEqual(self.find(rules_of(policy="ACCEPT"), rules_of(self.OPEN)), {})
        limited = "-A INPUT -p tcp -m tcp --dport 5822 -m limit --limit 3/min -j ACCEPT"
        self.assertEqual(self.find(rules_of(limited), rules_of(limited)), {})
        self.assertNotEqual(self.find(rules_of(limited), rules_of(self.OPEN)), {})

    def test_leaves_out_the_addresses_of_containers(self):
        # Docker adds these only after UFW has started, and nobody outside reaches a container by them.
        allowed = rules_of(self.OPEN)
        docker = "*raw\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -d 172.18.0.2/32 ! -i docker_gwbridge -j DROP\nCOMMIT\n"
        text = f"{docker}*filter\n:INPUT DROP [0:0]\n{self.OPEN}\nCOMMIT\n"
        self.assertEqual(self.find(audit.Ruleset(text, allowed.own_addresses, [CONTAINERS]), allowed), {})
        for address, is_open in (("192.0.2.5", True), ("192.0.2.99", True), ("172.18.0.2", False)):
            with self.subTest(address):
                refused = rules_of(f"-A INPUT -d {address}/32 -j DROP", self.OPEN)
                self.assertEqual(self.find(refused, allowed) != {}, is_open)
        later = rules_of("-A INPUT -d 192.0.2.99/32 -p tcp -m tcp --dport 5822 -j ACCEPT")
        self.assertNotEqual(self.find(rules_of(), later), {})

    def test_looks_at_the_tables_before_the_filter(self):
        guard = "*mangle\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m conntrack --ctstate NEW -j DROP\nCOMMIT\n"
        self.assertNotEqual(self.find(rules_of(self.OPEN, others=guard), rules_of(self.OPEN)), {})
        web = "-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT"
        for target, is_open in (
            ("REDIRECT --to-ports 5822", True), ("DNAT --to-destination :5822", True), ("DNAT --to-destination 192.0.2.5:5822", True),
            # Another machine now, but the address can become one of this machine.
            ("DNAT --to-destination 10.9.0.1:5822", True), ("DNAT --to-destination 198.51.100.1-198.51.100.9:5822", True),
            ("DNAT --to-destination 10.9.0.1:80", False), ("DNAT --to-destination 172.18.0.2:5822", False), ("REDIRECT --to-ports 8000", False),
        ):
            redirect = f"*nat\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m tcp --dport 443 -j {target}\nCOMMIT\n"
            later = rules_of(web, "-A INPUT -m conntrack --ctstate DNAT -j ACCEPT", others=redirect)
            with self.subTest(target):
                self.assertEqual(self.find(rules_of(web), later) != {}, is_open)

        for target in ("DNAT --to-destination 192.0.2.1-192.0.2.9:5822", "NETMAP --to 192.0.2.5/32"):
            redirect = f"*nat\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m tcp --dport 443 -j {target}\nCOMMIT\n"
            with self.subTest(target), self.assertRaises(audit.Unknown):
                self.find(rules_of(web), rules_of(web, others=redirect))

    def test_an_address_that_the_machine_gets_later(self):
        refused = "-A INPUT ! -d 10.9.0.1/32 -p tcp -m tcp --dport 5822 -j DROP"
        self.assertNotEqual(self.find(rules_of(), rules_of(refused, self.OPEN)), {})
        self.assertEqual(self.find(rules_of(), rules_of(refused.replace("10.9.0.1/32", "172.18.0.2/32"), self.OPEN)), {})
        redirect = "*nat\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m tcp --dport 443 -j REDIRECT --to-ports 5822\nCOMMIT\n"
        self.assertNotEqual(self.find(rules_of(), rules_of("-A INPUT -d 10.9.0.0/24 -p tcp -j ACCEPT", others=redirect)), {})
        # What is loaded already counts the same way.
        forward = "*nat\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m tcp --dport 443 -j DNAT --to-destination 10.9.0.1:5822\nCOMMIT\n"
        loaded = rules_of("-A INPUT -m conntrack --ctstate DNAT -j ACCEPT", others=forward)
        self.assertEqual(self.find(loaded, loaded), {})

    def test_names_only_who_is_new(self):
        office = "-A INPUT -s 203.0.113.0/24 -p tcp -m tcp --dport 5822 -j ACCEPT"
        banned = rules_of("-A INPUT -s 203.0.113.7/32 -j DROP", office)
        self.assertEqual(list(self.find(banned, rules_of(office))), [(office, "203.0.113.7/32")])
        self.assertEqual(list(self.find(rules_of(), banned)), [(office, "203.0.113.0/24")])

    def describe_now(self, *lines, others="", before=None):
        texts = [f"{text}*filter\n:INPUT DROP [0:0]\n" + "".join(f"{line}\n" for line in some) + "COMMIT\n" for text, some in ((others, lines), ("", before or []))]
        routes = {"-4": [{"dst": "default", "dev": "eth0"}], "-6": [{"dst": "default", "nexthops": [{"dev": "eth1"}]}, {"dst": "default", "dev": "tailscale0"}]}
        with mock.patch.multiple(
            audit, read_loaded_texts=lambda: {"ipv4": texts[0], "ipv6": audit.NOTHING_LET_IN}, read_ssh_ports=lambda: [5822], read_all_addresses=lambda: [],
            run_command=lambda arguments: json.dumps(routes[arguments[2]]), read_text=lambda path: texts[1] if path.endswith("4") else audit.NOTHING_LET_IN,
        ):
            return audit.describe_ssh(audit.describe_ssh_now) if before is None else audit.describe_ssh(audit.describe_ssh_since, "/x")

    def test_says_who_gets_in_now(self):
        port = "-p tcp -m tcp --dport 5822 -j ACCEPT"
        for lines, expected in (
            ([], "closed"), ([self.OPEN], f"open {self.OPEN}"), (["-A INPUT -i tailscale0 -j ACCEPT"], "closed"),
            (["-A INPUT -i wg0 -j ACCEPT"], "closed, but let in over wg0"), ([f"-A INPUT -i eth0 {port}"], f"open -A INPUT -i eth0 {port}"),
            ([f"-A INPUT -i eth+ {port}"], f"open -A INPUT -i eth+ {port}"), ([f"-A INPUT ! -i wg0 {port}"], f"open -A INPUT ! -i wg0 {port}"),
            (["-A INPUT -m conntrack --ctstate DNAT -j ACCEPT"], "closed"),
            ([f"-A INPUT -s 203.0.113.0/24 {port}", f"-A INPUT -s 10.0.0.0/8 {port}"], "closed, but let in from 10.0.0.0/8, from 203.0.113.0/24"),
            ([f"-A INPUT -s 0.0.0.0/1 {port}"], f"open -A INPUT -s 0.0.0.0/1 {port}"),
        ):
            with self.subTest(lines):
                self.assertEqual(self.describe_now(*lines), expected)
        guard = "*mangle\n:INPUT ACCEPT [0:0]\n:fleet-load - [0:0]\n-A INPUT -j fleet-load\n-A fleet-load -p tcp -j DROP\nCOMMIT\n"
        self.assertEqual(self.describe_now(self.OPEN, others=guard), f"open {self.OPEN}")

    def test_says_who_is_new_since_a_load(self):
        office = "-A INPUT -s 203.0.113.0/24 -p tcp -m tcp --dport 5822 -j ACCEPT"
        for before, now, expected in (
            ([], [], "closed"), ([office], [office], "closed"), ([], [office], f"open {office}"), (["-A INPUT -i wg0 -j ACCEPT"],) * 2 + ("closed",),
            ([self.OPEN], [self.OPEN], "closed"), ([office], [self.OPEN], f"open {self.OPEN}"),
        ):
            with self.subTest([before, now]):
                self.assertEqual(self.describe_now(*now, before=before), expected)

    def test_gives_up_in_time(self):
        with mock.patch.dict(audit.COMPARISON_TIME, {"ends_at": 0}), self.assertRaises(audit.Unknown):
            self.find(rules_of(), rules_of(self.OPEN))

    def test_finds_the_port_that_leads_to_ssh(self):
        seen = ["-A INPUT -m conntrack --ctstate DNAT -j ACCEPT"]
        for lines in (
            # The port is in the jump, or in no rule at all.
            [":r - [0:0]", "-A PREROUTING -p tcp -m tcp --dport 443 -j r", "-A r -p tcp -j REDIRECT --to-ports 5822"],
            [f"-A PREROUTING -p tcp -m tcp --dport {port} -j RETURN" for port in (1, 1000, 2000)]
            + ["-A PREROUTING -p tcp -m tcp --dport 1000:2000 -j REDIRECT --to-ports 5822"],
        ):
            redirect = "\n".join(["*nat", ":PREROUTING ACCEPT [0:0]", *lines, "COMMIT\n"])
            for now in (rules_of(*seen), rules_of()):
                with self.subTest(lines):
                    self.assertNotEqual(self.find(now, rules_of(*seen, others=redirect)), {})
        to = "*nat\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING -p tcp -m tcp --dport 2222 -j {}\nCOMMIT\n"
        named = ["-A INPUT -d 192.0.2.5/32 -p tcp -m tcp --dport 5822 -j ACCEPT", "-A INPUT -d 192.0.2.99/32 -p tcp -m tcp --dport 5822 -j ACCEPT"]
        for line, target, is_open in (
            (named[0], "DNAT --to-destination 192.0.2.5:5822", True), (named[0], "REDIRECT --to-ports 5822", True), (named[1], "DNAT --to-destination 192.0.2.5:5822", False),
        ):
            with self.subTest(line=line, target=target):
                self.assertEqual(self.find(rules_of(line), rules_of(line, others=to.format(target))) != {}, is_open)

    def test_a_chain_can_have_the_name_of_a_target(self):
        for name in ("HL", "ULOG", "TRACE", "AUDIT"):
            with self.subTest(name):
                self.assertNotEqual(self.find(rules_of(), rules_of(f"-A INPUT -j {name}", f"-A {name} -p tcp -j ACCEPT")), {})

    def test_an_answer_can_change_with_what_writes_it(self):
        for loaded, table, line in (
            ("-A INPUT -p tcp -m mark --mark 0x1 -j ACCEPT", "mangle", "-p tcp -j MARK --set-xmark 0x1/0xffffffff"),
            ("-A INPUT -p tcp -m connmark --mark 0x1 -j ACCEPT", "mangle", "-p tcp -j CONNMARK --set-xmark 0x1/0xffffffff"),
            ("-A INPUT -p tcp -m recent --rcheck --name K --rsource -j ACCEPT", "mangle", "-m recent --set --name K --rsource"),
            ("-A INPUT -p tcp -m set --match-set K src -j ACCEPT", "mangle", "-j SET --add-set K src"),
            ("-A INPUT -p tcp -m conntrack --ctstate UNTRACKED -j ACCEPT", "raw", "-p tcp -m tcp --dport 5822 -j CT --notrack"),
        ):
            others = f"*{table}\n:PREROUTING ACCEPT [0:0]\n-A PREROUTING {line}\nCOMMIT\n"
            with self.subTest(loaded):
                self.assertNotEqual(self.find(rules_of(loaded), rules_of(loaded, others=others)), {})
                # Nothing that writes it has changed.
                other = "-A INPUT -p tcp -m tcp --dport 80 -j ACCEPT"
                self.assertEqual(self.find(rules_of(loaded, others=others), rules_of(loaded, other, others=others)), {})
        mark, connmark = (f"-A INPUT -p tcp -m {module} --mark 0x1 -j ACCEPT" for module in ("mark", "connmark"))
        self.assertNotEqual(self.find(rules_of(mark), rules_of(mark, connmark)), {})
        quota = "-A INPUT -p tcp -m quota --quota 5 -j ACCEPT"
        self.assertNotEqual(self.find(rules_of(quota), rules_of(quota)), {})

    def test_a_limit_of_ufw_closes_nothing(self):
        def limit(source):
            return [
                f"-A INPUT -s {source}/32 -m recent --set --name DEFAULT --mask 255.255.255.255 --rsource",
                f"-A INPUT -s {source}/32 -m recent --update --seconds 30 --hitcount 6 --name DEFAULT --mask 255.255.255.255 --rsource -j ufw-user-limit",
                f"-A INPUT -s {source}/32 -j ufw-user-limit-accept", "-A ufw-user-limit -j REJECT", "-A ufw-user-limit-accept -j ACCEPT",
            ]
        one, another = limit("203.0.113.4"), limit("203.0.113.5")[:1]
        self.assertEqual(self.find(rules_of(*one), rules_of(*another, *one)), {})

    def test_other_flags_beside_syn(self):
        for flags, is_open in (("SYN,PSH SYN,PSH", True), ("FIN,SYN,RST,ACK SYN", True), ("SYN,ACK SYN,ACK", False), ("SYN,RST RST", False)):
            with self.subTest(flags):
                self.assertEqual(self.find(rules_of(), rules_of(f"-A INPUT -p tcp -m tcp --tcp-flags {flags} -j ACCEPT")) != {}, is_open)

    def test_gives_up_when_there_are_too_many_conditions(self):
        lines = [f"-A INPUT -p tcp -m mark --mark {number} -m string --string x{number} -j DROP" for number in range(20)]
        with self.assertRaises(audit.Unknown):
            self.find(rules_of(*lines, self.OPEN), rules_of(*lines, self.OPEN))

    def test_long_lists_take_no_long_time(self):
        lines = [f"-A INPUT -s 198.18.{number // 256}.{number % 256}/32 -j DROP" for number in range(5000)]
        started = time.monotonic()
        self.assertEqual(self.find(rules_of(*lines), rules_of(*lines, "-A INPUT -p udp -j ACCEPT")), {})
        self.assertLess(time.monotonic() - started, 20)


class FilesThatAShellReads(unittest.TestCase):
    def test_only_plain_settings_are_understood(self):
        audit.require_plain_settings("x", '# y\n\nIPV6=yes\nDEFAULT_INPUT_POLICY="DROP"  # z\nIPT_MODULES="a b"\n', audit.UFW_DEFAULT_NAMES)
        for line in (
            "export DEFAULT_INPUT_POLICY=ACCEPT", "X=1; DEFAULT_INPUT_POLICY=ACCEPT", 'DEFAULT_INPUT_POLICY="ACCEPT";', "IPV6=$(echo yes)", "IPV6=`x`",
            "Y=ACCEPT", "IPV6=$Y", 'DEFAULT_INPUT_POLICY="accept"', "iptables -I INPUT -j ACCEPT", 'IPV6="yes"no', "IPV6=yes iptables -F", "RULES_PATH=/x",
            "IPV6=yes\\", "IPV6=yes\r", "IPV6='a\nb'", ". /x", "IPV6=yes#x",
        ):
            with self.subTest(line), self.assertRaises(audit.Unknown) as caught:
                audit.require_plain_settings("/etc/default/ufw", f"# first\n{line}\n", audit.UFW_DEFAULT_NAMES)
            self.assertIn("/etc/default/ufw, line 2", caught.exception.detail)
        with self.assertRaises(audit.Unknown):
            audit.require_plain_settings("x", "DEFAULT_INPUT_POLICY=ACCEPT\n", audit.UFW_MAIN_NAMES)

    def check_scripts(self, content, recorded="", mode=0o750):
        with tempfile.TemporaryDirectory() as folder:
            path, record = pathlib.Path(folder, "before.init"), pathlib.Path(folder, "record")
            path.write_bytes(content)
            path.chmod(mode)
            record.write_text(recorded.replace("PATH", str(path)))
            with mock.patch.object(audit, "UFW_SCRIPTS", (str(path),)), mock.patch.object(audit, "UFW_SCRIPTS_RECORD", str(record)):
                audit.require_known_scripts()

    def test_a_script_counts_only_when_it_is_known(self):
        templates = TESTS.parents[1] / "firewall" / "templates"
        for name in ("before.init", "after.init"):
            text = (templates / f"{name}.j2").read_text().replace("{{ fleet_ssh_port }}", "2222").replace("{{ ansible_managed }}", "x")
            condition = re.compile(r"{% if not fleet_is_locked_down.*?\n(.*?){% endif %}\n", re.DOTALL)
            for script in (condition.sub("", text), condition.sub(r"\1", text)):
                with self.subTest(name):
                    self.assertNotIn("{%", script)
                    self.assertIn(hashlib.sha256(audit.strip_script(script).encode()).hexdigest(), audit.FLEET_UFW_SCRIPTS[name])
        own = b"#!/bin/sh\niptables -I INPUT -j ACCEPT\n"
        self.check_scripts(own, mode=0o640)
        self.check_scripts(own, recorded=f"{hashlib.sha256(own).hexdigest()}  PATH\n")
        for content, recorded in ((own, ""), (own + b"#", f"{hashlib.sha256(own).hexdigest()}  PATH\n"), (b"#!/bin/sh\nexec /x\n", "")):
            with self.assertRaises(audit.Unknown) as caught:
                self.check_scripts(content, recorded)
            self.assertIn("sudo fleet-rollback load", caught.exception.detail)


# Those of a package differ between versions and distributions, and so would the numbers of the lines.
OWN_RULES = TESTS / "ufw"
STOCK_RULES = pathlib.Path("/usr/share/ufw/iptables")
# The second one is that of Fedora.
UFW_INIT = next((path for path in (audit.UFW_INIT, "/usr/libexec/ufw/ufw-init") if os.path.exists(path)), None)
AS_ROOT = [] if os.geteuid() == 0 else ["--user", "--map-root-user"]


def can_rehearse():
    try:
        return UFW_INIT is not None and subprocess.run(["unshare", *AS_ROOT, "--net", "iptables", "-S"], capture_output=True, check=False).returncode == 0
    except FileNotFoundError:
        return False


@unittest.skipUnless(can_rehearse(), "needs ufw and a network namespace")
class Rehearsal(unittest.TestCase):
    """With the real programs of UFW, in a network namespace. The cases are those of the role firewall_rules and of the web app."""

    SETTINGS = {
        "/etc/default/ufw": 'IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\nDEFAULT_OUTPUT_POLICY="ACCEPT"\nDEFAULT_FORWARD_POLICY="DROP"\n'
                            'DEFAULT_APPLICATION_POLICY="SKIP"\nMANAGE_BUILTINS=no\n',
        "/etc/ufw/ufw.conf": "ENABLED=no\nLOGLEVEL=low\n",
    }

    def setUp(self):
        self.stock = {**self.SETTINGS, **{f"/etc/ufw/{path.name}": path.read_text() for path in OWN_RULES.iterdir()}}
        self.addCleanup(audit.rehearse_ufw.cache_clear)
        self.now = self.rehearse(self.stock, {family: "" for family in ("ipv4", "ipv6")})["start"]

    @contextlib.contextmanager
    def machine(self, files, loaded):
        copy_ufw = audit.copy_ufw

        def copy_for_fedora(folder):
            # Its UFW keeps the rules of the owner in another folder.
            families = copy_ufw(folder)
            os.makedirs(f"{folder}/var/lib")
            os.symlink("../../etc/ufw", f"{folder}/var/lib/ufw")
            return families

        audit.rehearse_ufw.cache_clear()
        with tempfile.TemporaryDirectory() as folder, mock.patch.multiple(
            audit, REHEARSAL_FOLDER=folder, UFW_INIT=UFW_INIT, read_text=lambda path: files[path] if path in files else pathlib.Path(path).read_text(), read_file=lambda path: files[path].encode() if path in files else pathlib.Path(path).read_bytes(),
            is_absent=lambda path: path not in files and not os.path.exists(path) or path.endswith(".init"), read_loaded_text=loaded.__getitem__,
            read_all_addresses=lambda: [], copy_ufw=copy_for_fedora, glob=mock.Mock(glob=lambda _: []), read_ufw_settings=lambda: {"starts_at_boot": True, "default_policies": {"incoming": "deny"}},
            REHEARSAL_NAMESPACE=[*audit.REHEARSAL_NAMESPACE[:-1], *AS_ROOT, "--"],
        ):
            yield
            self.assertEqual(os.listdir(folder), [])

    def rehearse(self, files, loaded):
        with self.machine(files, loaded):
            return audit.rehearse_ufw()

    def find(self, file, line, loaded=None):
        """What the audit says when this line is put before the last COMMIT of a file, or at its end when it has none."""
        before, commit, rest = self.stock[file].rpartition("\nCOMMIT")
        files = {**self.stock, file: f"{before}\n{line}{commit}{rest}" if commit else f"{rest}{line}\n"}
        loaded = loaded or self.now
        with self.machine(files, loaded):
            found = audit.read_saved_openings(loaded, [22, 5822])
        return (found.value, found.problems) if isinstance(found, audit.Partial) else (found, [])

    def test_the_files_as_they_are_open_nothing(self):
        for file in self.stock:
            with self.subTest(file):
                self.assertEqual(self.find(file, ""), ([], []))

    def test_the_files_of_this_machine_open_nothing(self):
        if not STOCK_RULES.exists():
            self.skipTest("the package has no files of its own here")
        self.stock = {**self.SETTINGS, **{f"/etc/ufw/{path.name}": path.read_text() for path in STOCK_RULES.glob("*.rules")}}
        # Fedora lets SSH in with its files.
        files = {path: re.sub(r"^.*dapp_SSH.*$", "", text, flags=re.MULTILINE) for path, text in self.stock.items()}
        with self.machine(files, self.now):
            self.assertEqual(audit.read_saved_openings(self.now, [22, 5822]), [])

    def find_problem(self, loaded=None, files=None, **changes):
        """The reason why the audit cannot tell, with a line that opens SSH in both families, so that no answer is a wrong one."""
        opened = {path: text.replace("### END RULES ###", f"-A {'ufw6' if '6' in path else 'ufw'}-user-input -p tcp --dport 5822 -j ACCEPT\n### END RULES ###") for path, text in self.stock.items()}
        with self.machine({**opened, **(files or {})}, loaded or self.now), (mock.patch.multiple(audit, **changes) if changes else contextlib.nullcontext()):
            found = audit.read_saved_openings(loaded or self.now, [22, 5822])
        self.assertIsInstance(found, audit.Partial)
        self.assertEqual((found.value, len(found.problems)), ([], 1))
        return found.problems[0]

    @contextlib.contextmanager
    def programs(self, **scripts):
        """A folder with programs that come before those of the machine."""
        with tempfile.TemporaryDirectory() as folder:
            for name, script in scripts.items():
                path = pathlib.Path(folder, name)
                path.write_text(f"#!/bin/sh\n{script}\n")
                path.chmod(0o755)
            yield folder

    def with_programs(self, **scripts):
        with self.programs(**scripts) as folder:
            return self.find_problem(COMMAND_ENVIRONMENT={**audit.COMMAND_ENVIRONMENT, "PATH": f"{folder}:{audit.COMMAND_ENVIRONMENT['PATH']}"})

    def test_a_namespace_that_cannot_be_made_is_a_problem(self):
        self.assertIn("gives no network namespace: unshare: unshare failed: Operation not permitted", self.with_programs(
            unshare='echo "unshare: unshare failed: Operation not permitted" >&2; exit 1'))
        # Also when only the first ones could be made.
        real = shutil.which("unshare", path=audit.COMMAND_ENVIRONMENT["PATH"])
        for way in ("rules", "load"):
            with self.subTest(way):
                self.assertIn("gives no network namespace", self.with_programs(
                    unshare=f'for last; do :; done; if [ "$last" != {way} ]; then exec {real} "$@"; fi; echo "unshare: cannot" >&2; exit 1'))
        with self.machine(self.stock, self.now), mock.patch.object(audit, "REHEARSAL_NAMESPACE", ["no-such-program"]), self.assertRaises(audit.Unknown) as caught:
            audit.rehearse_ufw()
        self.assertEqual(caught.exception.reason, audit.NOT_INSTALLED)

    def test_a_family_that_cannot_be_loaded_is_a_problem(self):
        for program in ("iptables", "ip6tables"):
            with self.subTest(program):
                self.assertIn("iptables or ip6tables does not work in a network namespace: modprobe: cannot", self.with_programs(
                    **{program: 'echo "modprobe: cannot find the module" >&2; exit 3'}))

    def test_a_program_that_fails_is_a_problem(self):
        fail = 'echo "error: no permission" >&2; exit 1'
        for program in ("iptables-save", "ip6tables-save", "iptables-restore", "ip6tables-restore"):
            with self.subTest(program):
                self.assertIn("no permission", self.with_programs(**{program: fail}))

    def test_a_result_without_an_answer_is_a_problem(self):
        """Programs that say that all is well, and have shown nothing."""
        for program in ("iptables-save", "ip6tables-save"):
            with self.subTest(program):
                self.assertIn("UFW has left out /etc/ufw/", self.with_programs(**{program: "exit 0"}))
                self.assertIn("rules that only nft can show", self.with_programs(
                    **{program: "echo \"# Table \\`nat' is incompatible, use 'nft' tool.\""}))

    def test_ufw_that_leaves_out_a_file_is_a_problem(self):
        """ufw-init leaves out the files for IPv6 without a word when ip6tables fails."""
        without_ipv6 = f'sed -i s/^IPV6=yes/IPV6=no/ "$2/etc/default/ufw"; exec {UFW_INIT} "$@"'
        for name, script in (
            ("before6", without_ipv6), ("after", f': > "$2/etc/ufw/after.rules"; echo "*filter\nCOMMIT" > "$2/etc/ufw/after.rules"; exec {UFW_INIT} "$@"'),
            ("before", "exit 0"), ("user6", f'printf "*filter\\nCOMMIT\\n" > "$2/etc/ufw/user6.rules"; exec {UFW_INIT} "$@"'),
        ):
            with self.subTest(name), self.programs(init=script) as folder:
                # Not loaded before, so that only the load of all files reads them.
                problem = self.find_problem(loaded={"ipv4": "", "ipv6": ""}, UFW_INIT=f"{folder}/init")
                self.assertIn(f"UFW has left out /etc/ufw/{name}.rules", problem)
        with self.programs(init='echo "problem running" >&2; exit 1') as folder:
            self.assertIn("UFW cannot load its files as they are now: problem running", self.find_problem(UFW_INIT=f"{folder}/init"))

    def test_rules_that_cannot_be_copied_are_a_problem(self):
        self.assertIn("could not be copied", self.find_problem(loaded={**self.now, "ipv6": "*filter\n-A nowhere -j ACCEPT\nCOMMIT\n# Completed on a day\n"}))
        self.assertIn("the table nat has rules that only nft can show", self.find_problem(
            loaded={**self.now, "ipv4": f"# Table `nat' is incompatible, use 'nft' tool.\n{self.now['ipv4']}"}))

    def test_ipv6_that_ufw_does_not_use_is_no_problem(self):
        settings = {"/etc/default/ufw": self.SETTINGS["/etc/default/ufw"].replace("IPV6=yes", "IPV6=no")}
        with self.machine({**self.stock, **settings}, self.now):
            self.assertEqual(audit.read_saved_openings(self.now, [22, 5822]), [])
        # The role firewall is about to turn it on.
        without_ipv6 = f'sed -i s/^IPV6=yes/IPV6=no/ "$2/etc/default/ufw"; exec {UFW_INIT} "$@"'
        with self.programs(init=without_ipv6) as folder, mock.patch.dict(audit.PLANNED_UFW_CHANGE, {"ipv6": True}):
            self.assertIn("UFW has left out /etc/ufw/before6.rules", self.find_problem(files=settings, UFW_INIT=f"{folder}/init"))

    def test_every_way_of_loading_has_to_read_the_files(self):
        leave_out = f'echo "*filter\nCOMMIT" > "$2/etc/ufw/before.rules"; exec {UFW_INIT} "$@"'
        # The load of all files stops UFW first, and the start of the machine does not.
        only_start = f'case "$3" in force-stop) : > "$2/stopped" ;; start) if [ -e "$2/stopped" ]; then rm "$2/stopped"; else {leave_out}; fi ;; esac; exec {UFW_INIT} "$@"'
# With the file put back, because the start of the machine comes after it.
        only_load = (
            f'if [ "$3" = force-stop ]; then : > "$2/stopped"; exec {UFW_INIT} "$@"; fi; [ -e "$2/stopped" ] || exec {UFW_INIT} "$@"; rm "$2/stopped"\n'
            f'file="$2/etc/ufw/before.rules"; cp "$file" "$file.kept"; echo "*filter\nCOMMIT" > "$file"; {UFW_INIT} "$@"; code=$?; mv "$file.kept" "$file"; exit "$code"'
        )
        only_commands = f'if [ "$3" = start ] && [ -e "$2/command0.ipv6" ]; then {leave_out}; fi; exec {UFW_INIT} "$@"'
        for way, script, commands in (("load", only_load, []), ("start", only_start, []), ("commands", only_commands, [["logging", "low"]])):
            # With an opening the answer would be one, so that only the proof tells.
            with self.subTest(way), self.programs(init=script) as folder, mock.patch.dict(audit.PLANNED_UFW_CHANGE, {"commands": commands}), \
                    self.machine(self.stock, self.now), mock.patch.object(audit, "UFW_INIT", f"{folder}/init"), self.assertRaises(audit.Unknown) as caught:
                audit.rehearse_ufw()
            self.assertIn("UFW has left out /etc/ufw/before.rules", caught.exception.detail)
        real = shutil.which("ip6tables-restore", path=audit.COMMAND_ENVIRONMENT["PATH"])
        # Only a change of one rule runs this program without the script of UFW.
        with self.subTest("rules"):
            self.assertIn("UFW has left out /etc/ufw/user6.rules", self.with_programs(
                **{"ip6tables-restore": f'if [ "$1" = -n ]; then cat > /dev/null; exit 0; fi; exec {real} "$@"'}))

    def test_the_proofs_are_not_in_the_result(self):
        for way, families in self.rehearse(self.stock, self.now).items():
            for family, text in families.items():
                with self.subTest(way, family=family):
                    self.assertNotIn("fleet-read", text)

    def test_an_empty_file_is_a_problem(self):
        for name in ("before", "after", "user", "before6", "after6", "user6"):
            with self.subTest(name):
                self.assertIn("UFW cannot load its files as they are now", self.find_problem(files={f"/etc/ufw/{name}.rules": ""}))

    def test_a_list_that_was_cut_off_is_a_problem(self):
        """iptables-save ends with code 0 when the disk is full. The chains come first, so the proofs are there."""
        for program in ("iptables-save", "ip6tables-save"):
            real = shutil.which(program, path=audit.COMMAND_ENVIRONMENT["PATH"])
            for cut in ("sed '/^-A/,$d'", "sed '/^COMMIT/d'", "sed '/^# Completed/d'"):
                with self.subTest(program, cut=cut):
                    self.assertIn("was cut off", self.with_programs(**{program: f"{real} | {cut}"}))
        self.assertIn("was cut off", self.find_problem(loaded={**self.now, "ipv6": self.now["ipv6"][:900]}))

    def test_a_full_disk_is_a_problem(self):
        with self.machine(self.stock, self.now), mock.patch.object(audit, "write_file", side_effect=OSError(28, "No space left on device")), \
                self.assertRaises(audit.Unknown) as caught:
            audit.rehearse_ufw()
        self.assertIn("No space left on device", caught.exception.detail)

    def test_a_rehearsal_that_takes_too_long_leaves_nothing_behind(self):
        mark = f"31{os.getpid()}"
        with self.programs(init=self.STUBBORN.format(mark)) as folder:
            self.assertIn("took over", self.find_problem(UFW_INIT=f"{folder}/init", REHEARSAL_SECONDS=2))
        self.assertTrue(self.has_ended(mark))

    # Does not end when it is asked to, below a shell and in a session of its own.
    STUBBORN = "trap '' TERM INT; (trap '' TERM INT; setsid sleep {}) & wait"

    def has_ended(self, mark):
        for _ in range(30):
            if not self.is_running(mark):
                return True
            time.sleep(0.1)
        return False

    def is_running(self, mark):
        return subprocess.run(["pgrep", "-f", f"^sleep {mark}"], capture_output=True, check=False).returncode == 0

    def test_nothing_runs_on_when_the_audit_ends_in_the_middle(self):
        for number in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
            mark = f"32{os.getpid()}{number:02}"
            with self.subTest(number), self.programs(init=self.STUBBORN.format(mark)) as folder:
                namespace = [*audit.REHEARSAL_NAMESPACE[:-1], *AS_ROOT, "--"]
                program = (
                    "import importlib.machinery, importlib.util, signal, sys; sys.dont_write_bytecode = True\n"
                    # A shell lets what it starts in the background ignore this one.
                    "signal.signal(signal.SIGINT, signal.default_int_handler)\n"
                    f"loader = importlib.machinery.SourceFileLoader('audit', {audit.__file__!r})\n"
                    "audit = importlib.util.module_from_spec(importlib.util.spec_from_loader('audit', loader)); loader.exec_module(audit)\n"
                    f"audit.UFW_INIT, audit.REHEARSAL_NAMESPACE = {folder + '/init'!r}, {namespace!r}\n"
                    f"audit.run_rehearsal({folder!r}, 'start')\n"
                )
                process = subprocess.Popen([sys.executable, "-c", program], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                for _ in range(100):
                    if self.is_running(mark):
                        break
                    time.sleep(0.1)
                else:
                    self.fail("the rehearsal did not begin")
                process.send_signal(number)
                process.wait(10)
                self.assertTrue(self.has_ended(mark))

    def test_removes_the_folder_of_an_audit_that_was_killed(self):
        with self.machine(self.stock, self.now):
            old, new = (pathlib.Path(audit.REHEARSAL_FOLDER, f"fleet-rehearsal.{name}") for name in ("old", "new"))
            old.mkdir()
            new.mkdir()
            os.utime(old, (0, 0))
            audit.rehearse_ufw()
            self.assertEqual([old.exists(), new.exists()], [False, True])
            new.rmdir()

    def test_a_load_that_was_cut_off_opens_nothing(self):
        """Between the stop of UFW and its start all rules are gone, and only the chains of before.init and of "load" keep SSH closed."""
        names = (audit.RELOAD_GUARD, audit.LOAD_GUARD)
        for left in (names, names[:1], names[1:]):
            places = [("PREROUTING" if name == audit.RELOAD_GUARD else "INPUT", name) for name in left]
            cut_off = {family: "*mangle\n" + "".join(f":{chain} ACCEPT [0:0]\n:{name} - [0:0]\n" for chain, name in places) + "".join(
                f"-A {chain} -j {name}\n-A {name} -p tcp -j DROP\n" for chain, name in places
            ) + "COMMIT\n# Completed \n*filter\n:INPUT ACCEPT [0:0]\nCOMMIT\n# Completed \n" for family in ("ipv4", "ipv6")}
            line = "-A ufw-user-input -p tcp --dport 5822 -j ACCEPT"
            with self.subTest(left):
                self.assertEqual(self.find("/etc/ufw/user.rules", "", cut_off), ([], []))
                found, problems = self.find("/etc/ufw/before.rules", line.replace("user", "before"), cut_off)
                self.assertEqual(([opening["widens"] for opening in found], problems), ([True], []))
                with self.machine(self.stock, cut_off), mock.patch.object(audit, "read_ssh_ports", return_value=[22, 5822]), \
                        mock.patch.object(audit, "read_loaded_texts", return_value=cut_off):
                    self.assertEqual(audit.describe_ssh(audit.describe_ssh_after_load), "closed")
                # The same for an update, which asks with a command.
                with mock.patch.dict(audit.PLANNED_UFW_CHANGE, commands=[["app", "update", "all"]]):
                    self.assertEqual(self.find("/etc/ufw/user.rules", "", cut_off), ([], []))

    def test_the_chains_of_a_load_that_was_cut_off_hide_nothing(self):
        guard = f"*mangle\n:PREROUTING ACCEPT [0:0]\n:{audit.RELOAD_GUARD} - [0:0]\n-A PREROUTING -j {audit.RELOAD_GUARD}\n-A {audit.RELOAD_GUARD} -p tcp -j DROP\nCOMMIT\n# Completed \n"
        whole = {family: re.sub(r"^\*mangle\n.*?^COMMIT\n# Completed.*?\n", "", text, flags=re.MULTILINE | re.DOTALL) + guard for family, text in self.now.items()}

        def find(loaded, *commands):
            with mock.patch.dict(audit.PLANNED_UFW_CHANGE, commands=list(commands)):
                found, problems = self.find("/etc/ufw/user.rules", "", loaded)
            self.assertEqual(problems, [])
            return {opening["family"] for opening in found if opening["widens"]}

        self.assertEqual(find(whole), set())
        # A load leaves the rules of others in INPUT, and takes the chain away.
        by_hand = {family: text.replace("\n-A INPUT ", "\n-A INPUT -p tcp -m tcp --dport 5822 -j ACCEPT\n-A INPUT ", 1) for family, text in whole.items()}
        self.assertEqual(find(by_hand), {"ipv4", "ipv6"})
        # The second command loads everything, and then SSH is open until the last one.
        self.assertEqual(find(whole, ["allow", "5822/tcp"], ["default", "deny", "incoming"], ["delete", "allow", "5822/tcp"]), {"ipv4", "ipv6"})

    def test_every_spelling(self):
        cases = json.loads((TESTS.parents[1] / "firewall_rules" / "tests" / "loading.json").read_text())
        for case in cases:
            if "file" in case:
                with self.subTest(case["name"]):
                    self.assertEqual(self.find(case["file"], case["line"]), (case["openings"], case.get("problems", [])))

    def test_a_policy_in_a_file_of_rules(self):
        """Some versions of UFW set their own policy after the files, and with these it opens nothing."""
        line = ":INPUT ACCEPT [0:0]"
        path = "/etc/ufw/before.rules"
        files = {**self.stock, path: self.stock[path].replace("\nCOMMIT", f"\n{line}\nCOMMIT")}
        is_open = "\n:INPUT ACCEPT " in self.rehearse(files, self.now)["load"]["ipv4"]
        number = files[path].split("\n").index(line) + 1
        rule = f"-P INPUT ACCEPT (in {path}, line {number}, loaded at the next start)"
        found, problems = self.find(path, line)
        self.assertEqual(([opening["rule"] for opening in found], problems), ([rule] if is_open else [], []))

    def test_a_planned_command(self):
        # ufw makes no rule for IPv6 on a kernel without it.
        families = 2 if os.path.exists("/proc/sys/net/ipv6") else 1
        for command, expected in ((["allow", "8080/tcp"], 0), (["allow", "5822/tcp"], families), (["limit", "from", "203.0.113.7"], 1)):
            with self.subTest(command), mock.patch.dict(audit.PLANNED_UFW_CHANGE, {"commands": [command]}), self.machine(self.stock, self.now):
                found = audit.read_saved_openings(self.now, [5822])
                self.assertEqual([opening["widens"] for opening in found], [True] * expected)
                self.assertTrue(all("(in this change, " in opening["rule"] for opening in found), found)

    def test_says_what_the_files_hold_after_each_command(self):
        """`fleet-firewall-rules` compares them with what UFW has written, so a line of somebody else shows."""
        commands = [["allow", "8080/tcp"], ["default", "allow", "incoming"], ["delete", "allow", "8080/tcp"]]
        with mock.patch.dict(audit.PLANNED_UFW_CHANGE, {"commands": commands}), self.machine(self.stock, self.now):
            audit.rehearse_ufw()
        first, second, third = audit.FILES_AFTER_COMMANDS
        unchanged = {path: hashlib.sha256(self.stock[path].encode()).hexdigest() for path in audit.UFW_WRITES}
        self.assertEqual(first["/etc/default/ufw"], unchanged["/etc/default/ufw"])
        self.assertNotEqual(first["/etc/ufw/user.rules"], unchanged["/etc/ufw/user.rules"])
        changed = self.stock["/etc/default/ufw"].replace('INPUT_POLICY="DROP"', 'INPUT_POLICY="ACCEPT"')
        self.assertEqual(second["/etc/default/ufw"], hashlib.sha256(changed.encode()).hexdigest())
        self.assertNotEqual(third["/etc/ufw/user.rules"], first["/etc/ufw/user.rules"])

    def describe(self, describe, line="", loaded=None, **changes):
        before, commit, rest = self.stock["/etc/ufw/before.rules"].rpartition("\nCOMMIT")
        files = {**self.stock, "/etc/ufw/before.rules": f"{before}\n{line}{commit}{rest}"}
        with self.machine(files, loaded or self.now), mock.patch.multiple(audit, read_ssh_ports=lambda: [5822], **changes):
            return audit.describe_ssh(describe)

    def test_a_restart_counts_more_than_a_load(self):
        opening = "-A ufw-before-input -p tcp --dport 5822 -j ACCEPT"
        for describe in (audit.describe_ssh_after_load, audit.describe_ssh_after_start):
            self.assertEqual(self.describe(describe), "closed")
            self.assertTrue(self.describe(describe, opening).startswith("open -A ufw-before-input -p tcp -m tcp --dport 5822 -j ACCEPT (in /etc/ufw/before.rules, line "))
            self.assertEqual(self.describe(describe, "-A ufw-before-input -s 10.0.0.0/8 -p tcp --dport 5822 -j ACCEPT"), "closed")
        unknown = mock.Mock(side_effect=audit.Unknown("failed", "a script"))
        self.assertEqual(self.describe(audit.describe_ssh_after_load, require_known_scripts=unknown), "closed")
        self.assertEqual(self.describe(audit.describe_ssh_after_start, require_known_scripts=unknown), "unknown a script")
        self.assertTrue(self.describe(audit.describe_ssh_after_start, opening, require_known_scripts=unknown).startswith("open "))
        off = {"starts_at_boot": False, "default_policies": {"incoming": "deny"}}
        self.assertTrue(self.describe(audit.describe_ssh_after_start, read_ufw_settings=lambda: off).startswith("open UFW does not start"))
        absent = audit.is_absent
        self.assertIn("is missing", self.describe(audit.describe_ssh_after_start, is_absent=lambda path: path == audit.UFW_MAIN_SETTINGS or absent(path)))
        # The guard of a load that was killed hides what is behind it, until the machine starts.
        guard = "*mangle\n:INPUT ACCEPT [0:0]\n:fleet-load - [0:0]\n-A INPUT -j fleet-load\n-A fleet-load -p tcp -m conntrack --ctstate NEW -j DROP\nCOMMIT\n# Completed on\n"
        office = "-A ufw-before-input -s 203.0.113.0/24 -p tcp --dport 5822 -j ACCEPT"
        before, commit, rest = self.stock["/etc/ufw/before.rules"].rpartition("\nCOMMIT")
        loaded = self.rehearse({**self.stock, "/etc/ufw/before.rules": f"{before}\n{office}{commit}{rest}"}, self.now)["load"]
        loaded = {**loaded, "ipv4": loaded["ipv4"] + guard}
        self.assertEqual(self.describe(audit.describe_ssh_after_load, office, loaded), "closed")
        self.assertTrue(self.describe(audit.describe_ssh_after_start, office, loaded).startswith("open "))


class SavingService(unittest.TestCase):
    """The service on the central machine runs this program with most folders read-only."""

    SETTINGS = (TESTS.parent / "templates" / "fleet-audit.service.j2").read_text()

    def list_settings(self, name):
        return re.findall(rf"^{name}=(.*)$", self.SETTINGS, re.MULTILINE)

    def test_can_write_where_the_files_of_ufw_are_tried(self):
        folder = dict(setting.split("=", 1) for setting in self.list_settings("Environment"))["FLEET_REHEARSAL_FOLDER"]
        self.assertIn(folder, [f"%t/{name}" for name in self.list_settings("RuntimeDirectory")])
        # That one it cannot make itself there.
        self.assertIn(audit.SSHD_FOLDER, " ".join(self.list_settings("ExecStartPre")))

        program = (TESTS.parent / "files" / "fleet-audit").read_text()
        self.assertEqual(set(re.findall(r"mkdtemp\(.*dir=(\w+)", program)), {"REHEARSAL_FOLDER"})
        # ProtectSystem leaves only /dev, /proc and /sys as they are.
        self.assertTrue(audit.COMMAND_ENVIRONMENT["TMPDIR"].startswith("/dev/"))


@unittest.skipUnless(os.geteuid() == 0 and os.path.isdir("/run/systemd/system") and UFW_INIT == audit.UFW_INIT, "needs root, systemd and UFW")
class RehearsalInTheService(unittest.TestCase):
    """The real program with the real settings of the service, where systemd runs."""

    def test_says_what_can_let_ssh_in(self):
        settings = [
            line.replace("%t", "/run").replace("fleet-audit", "fleet-audit-test") for line in SavingService.SETTINGS.splitlines()
            if re.match(r"(Protect|Private|NoNew|Runtime|Environment=|ExecStartPre=)", line)
        ]
        program = TESTS.parent / "files" / "fleet-audit"
        # From the input, because a folder in /home can be closed for it.
        command = ["systemd-run", "--wait", "--pipe", "--quiet", "--collect", *(f"--property={line}" for line in settings)]
        result = subprocess.run(
            [*command, "python3", "-I", "-", "--section", "firewall"], input=program.read_bytes(), capture_output=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr.decode())
        answer = json.loads(result.stdout)["sections"]["firewall"]["ssh_openings"]
        self.assertEqual(answer["status"], "known", answer)


class Proxmox(unittest.TestCase):
    """The shapes were recorded on Proxmox VE 9.3, with other names and addresses."""

    VM = """\
#The database, password: hunter2
boot: order=scsi0;ide2;net0
cipassword: $5$abc
cores: 2
ide2: local:102/vm-102-cloudinit.qcow2,media=cdrom
ipconfig0: ip=192.0.2.20/24,gw=192.0.2.1,ip6=auto
memory: 1024
name: Database.Server
net0: virtio=BC:24:11:59:75:53,bridge=vmbr0,firewall=1,tag=30
net10: e1000=BC:24:11:59:75:54,bridge=vmbr1
scsi0: local:102/vm-102-disk-0.raw,iothread=1,size=4G
scsi1: /dev/disk/by-id/example,size=1.5T
scsihw: virtio-scsi-single
sockets: 2
unused0: local:102/vm-102-disk-1.raw

[before-update]
cores: 8
name: old
"""
    CONTAINER = """\
cores: 1
hostname: web
mp0: /srv/data,mp=/data
net0: name=eth0,bridge=vmbr1,gw=10.10.10.1,hwaddr=BC:24:11:91:E9:DE,ip=10.10.10.10/24,ip6=dhcp,type=veth
onboot: 1
rootfs: local:101/vm-101-disk-0.raw,size=1G
"""

    def test_a_virtual_machine_with_the_settings_in_use(self):
        listed = {"vmid": 102, "status": "stopped", "maxmem": 1073741824}
        guest = audit.describe_guest("vm", listed, audit.parse_guest_settings(self.VM))
        self.assertEqual((guest["id"], guest["name"], guest["state"], guest["cores"]), (102, "Database.Server", "stopped", 4))
        self.assertEqual(guest["disks"], [
            {"name": "scsi0", "storage": "local", "size_bytes": 4 * 1024**3},
            {"name": "scsi1", "storage": None, "size_bytes": 1536 * 1024**3},
        ])
        first, second = guest["networks"]
        self.assertEqual((first["bridge"], first["vlan"], first["hardware_address"]), ("vmbr0", 30, "bc:24:11:59:75:53"))
        self.assertEqual(first["addresses"], [{
            "address": "192.0.2.20", "family": "ipv4", "prefix_length": 24, "scope": "reserved", "source": "settings",
        }])
        self.assertEqual((second["name"], second["addresses"]), ("net10", []))
        self.assertEqual([first["complete_families"], second["complete_families"]], [["ipv4"], []])
        self.assertNotIn("hunter2", json.dumps(guest))
        self.assertNotIn("$5$abc", json.dumps(guest))

    def test_a_container_that_runs_shows_the_addresses_in_use(self):
        running = audit.parse_container_addresses(json.dumps([
            {"ifname": "lo", "address": "00:00:00:00:00:00", "addr_info": [{"local": "127.0.0.1", "prefixlen": 8}]},
            {"ifname": "eth0", "address": "bc:24:11:91:e9:de", "addr_info": [
                {"local": "10.10.10.11", "prefixlen": 24}, {"local": "fe80::1", "prefixlen": 64},
                {"local": "2001:db8::11", "prefixlen": 64}, {"local": "2001:db8::99", "prefixlen": 64, "temporary": True},
            ]},
            {"ifname": "docker0", "address": "02:42:ac:11:00:01", "addr_info": [{"local": "172.17.0.1", "prefixlen": 16}]},
        ]))
        listed = {"vmid": 101, "status": "running", "maxmem": 268435456}
        guest = audit.describe_guest("lxc", listed, audit.parse_guest_settings(self.CONTAINER), running)
        self.assertEqual([entry["address"] for entry in guest["networks"][0]["addresses"]], ["10.10.10.11", "2001:db8::11"])
        self.assertEqual({entry["source"] for entry in guest["networks"][0]["addresses"]}, {"running"})
        self.assertEqual(guest["networks"][0]["complete_families"], ["ipv4", "ipv6"])
        self.assertTrue(guest["starts_at_boot"])
        self.assertEqual([disk["storage"] for disk in guest["disks"]], [None, "local"])

    def test_a_container_that_is_off_shows_the_addresses_of_its_settings(self):
        settings = audit.parse_guest_settings(self.CONTAINER.replace("cores: 1\n", ""))
        guest = audit.describe_guest("lxc", {"vmid": 101, "status": "stopped"}, settings)
        self.assertIsNone(guest["cores"])
        self.assertEqual([entry["address"] for entry in guest["networks"][0]["addresses"]], ["10.10.10.10"])
        self.assertEqual(guest["networks"][0]["complete_families"], ["ipv4"])  # The other one comes by DHCP.

    def test_a_virtual_machine_whose_agent_answers_shows_the_addresses_in_use(self):
        answer = {"result": [
            {"name": "lo", "hardware-address": "00:00:00:00:00:00", "ip-addresses": [
                {"ip-address": "127.0.0.1", "ip-address-type": "ipv4", "prefix": 8}]},
            {"name": "ens18", "hardware-address": "BC:24:11:59:75:53"},
            {"name": "br0", "hardware-address": "bc:24:11:59:75:53", "ip-addresses": [
                {"ip-address": "10.10.10.30", "ip-address-type": "ipv4", "prefix": 24},
                {"ip-address": "fe80::be24:11ff:fe59:7553", "ip-address-type": "ipv6", "prefix": 64}]},
        ]}
        settings = audit.parse_guest_settings(self.VM)
        guest = audit.describe_guest(
            "vm", {"vmid": 102, "status": "running"}, settings, audit.parse_agent_addresses(answer)
        )
        first, second = guest["networks"]
        self.assertEqual([entry["address"] for entry in first["addresses"]], ["10.10.10.30"])
        self.assertEqual(first["complete_families"], ["ipv4", "ipv6"])
        self.assertEqual(second["complete_families"], [])  # The agent did not name this card.

    def test_only_a_running_virtual_machine_with_an_agent_is_asked(self):
        for text, expected in [("1", True), ("enabled=1,fstrim_cloned_disks=1", True), ("1,type=virtio", True), ("0", False), ("", False)]:
            self.assertEqual(audit.has_guest_agent({"agent": text}), expected, text)
        self.assertFalse(audit.has_guest_agent({}))
        questions = []

        def answer(path, timeout=None):
            questions.append(path)
            if path.endswith("/qemu"):
                return [{"vmid": 102, "status": "running"}, {"vmid": 103, "status": "stopped"}, {"vmid": 104, "status": "running"}]
            if path.endswith("/lxc"):
                return []
            raise audit.Unknown(audit.COMMAND_FAILED, "QEMU guest agent is not running")

        with mock.patch.object(audit, "find_proxmox_node", return_value="atlas"), \
                mock.patch.object(audit, "ask_proxmox", side_effect=answer), \
                mock.patch.object(audit, "read_text", side_effect=lambda path: self.VM if "104" in path else "agent: 1\n" + self.VM):
            guests = audit.read_proxmox_guests()
        # An agent that does not answer is no gap in the list, or a guest that is gone would never be noticed.
        self.assertIsInstance(guests, list)
        self.assertEqual([guest["id"] for guest in guests], [102, 103, 104])
        self.assertEqual([path for path in questions if "agent" in path], ["/nodes/atlas/qemu/102/agent/network-get-interfaces"])

    def test_no_agent_is_asked_after_the_time_for_all_of_them(self):
        with mock.patch.object(audit, "ask_proxmox", return_value={"result": []}) as ask:
            self.assertIsNone(audit.read_agent_addresses("atlas", 102, time.monotonic() - 1))
            ask.assert_not_called()
            self.assertEqual(audit.read_agent_addresses("atlas", 102, time.monotonic() + 60), {})

    def test_a_storage_that_is_not_there_has_no_size(self):
        pools = audit.describe_proxmox_storage([
            {"storage": "nas", "type": "nfs", "enabled": 1, "active": 0, "shared": 1, "content": "backup", "total": 0, "used": 0},
            {"storage": "local", "type": "dir", "enabled": 1, "active": 1, "shared": 0, "content": "iso,backup", "total": 100, "used": 7},
        ])
        self.assertEqual([(pool["name"], pool["size_bytes"], pool["used_bytes"]) for pool in pools], [("local", 100, 7), ("nas", None, None)])
        self.assertEqual(pools[0]["content"], ["backup", "iso"])

    def test_the_version(self):
        output = "pve-manager/9.3.1/4cbab754a7da645d (running kernel: 7.0.14-37-pve)\n"
        self.assertEqual(audit.parse_proxmox_version(output), "9.3.1")

    def test_rules_of_the_firewall(self):
        def read(name, level, owner=None):
            return audit.parse_firewall_file((FIREWALL / name).read_text(), level, owner)

        options, rules, problems = read("cluster.fw", "cluster")
        self.assertEqual((options, problems), ({"enable": "1"}, []))
        self.assertEqual([(rule["level"], rule["owner"], rule["direction"], rule["macro"], rule["action"]) for rule in rules], [
            ("cluster", None, "group", None, "web"), ("cluster", None, "in", "Ping", "ACCEPT"), ("group", "web", "in", None, "ACCEPT"),
        ])
        self.assertEqual((rules[2]["protocol"], rules[2]["destination_port"], rules[2]["comment"]), ("tcp", "80,443", "token=[hidden]"))
        _, rules, _ = read("host.fw", "node")
        self.assertEqual([rule["enabled"] for rule in rules], [True, True, True, False])
        self.assertEqual(rules[1]["icmp_type"], "echo-request")
        self.assertEqual((rules[2]["destination"], rules[2]["source_port"], rules[3]["interface"]), ("192.0.2.1", "53", "eth0"))
        options, rules, _ = read("guest.fw", "guest", "900")
        self.assertEqual((options["policy_in"], rules[0]["owner"]), ("REJECT", "900"))

    def test_broken_lines_of_the_firewall(self):
        text = (
            "[ALIASES]\nhome 192.0.2.0/24\n[IPSET management]\n192.0.2.1 # x\n"
            "[RULES]\nIN\nIN ACCEPT -what 1\nIN ACCEPT -p\nOUT DROP -p tcp # a # b\n"
        )
        _, rules, problems = audit.parse_firewall_file(text, "node")
        self.assertEqual([(rule["direction"], rule["comment"]) for rule in rules], [("out", "a # b")])
        self.assertEqual(problems, [f"node: line {number} is no rule" for number in (6, 7, 8)])

    ACCEPT_LOOPBACK = "-A PVEFW-HOST-IN -i lo -j ACCEPT\n"

    def find_openings(self, family="", replace=("", ""), ports=(22,)):
        text = (FIREWALL / f"ip{family}tables-save.txt").read_text()
        self.assertIn(replace[0], text)
        policies, rules = audit.parse_iptables_save(text.replace(*replace) if replace[0] else text)
        return audit.find_ssh_openings(policies, rules["filter"], ports)

    def test_openings_for_ssh_in_the_firewall_of_a_node(self):
        for family, address_list in (("", "PVEFW-0-management-v4"), ("6", "PVEFW-0-management-v6")):
            with self.subTest(family=family):
                (opening,) = self.find_openings(family)
                self.assertEqual((opening["source"], opening["ports"]), (f"ipset {address_list}", [22]))
                self.assertTrue(opening["rule"].endswith("--dport 22 -j RETURN, then -P INPUT ACCEPT"))
                self.assertEqual(self.find_openings(family, ports=[5822]), [])
                self.assertIn(None, [opening["source"] for opening in self.find_openings(family, ports=[8006])])

    def test_a_node_that_lets_everybody_in(self):
        rule = "-A PVEFW-HOST-IN -p tcp -m tcp --dport 22 -j RETURN\n"
        openings = self.find_openings(replace=(self.ACCEPT_LOOPBACK, self.ACCEPT_LOOPBACK + rule))
        self.assertIn(None, [opening["source"] for opening in openings])
        openings = self.find_openings(replace=("-A PVEFW-HOST-IN -j DROP\n", ""))
        self.assertIn("-P INPUT ACCEPT", [opening["rule"] for opening in openings])
        # Proxmox takes its chains away when its firewall is off.
        self.assertEqual(audit.find_ssh_openings({"INPUT": "ACCEPT"}, [], [22])[0]["rule"], "-P INPUT ACCEPT")

    def test_a_firewall_of_a_node_that_does_not_start_with_it(self):
        for starts, expected in ((True, 0), (False, 1)):
            with mock.patch.object(audit, "is_absent", side_effect=lambda path: path != "/usr/bin/pveversion"), \
                    mock.patch.object(audit, "read_unit", return_value={"starts_at_boot": starts}):
                self.assertEqual(len(audit.read_saved_openings({"ipv4": ""}, [22])), expected)
                self.assertEqual(audit.read_saved_openings({"ipv4": ""}, []), [])

    def test_a_group_that_opens_ssh_on_a_node(self):
        for ports, expected in (("443", 1), ("22,443", 2)):
            self.assertEqual(len(self.find_openings(replace=("--dports 80,443", f"--dports {ports}"))), expected)

    def test_interfaces_that_fleet_closed_are_named(self):
        rule = "-A PVEFW-HOST-IN -i vmbr0 -p tcp -m tcp --dport 22 -j DROP\n"
        (opening,) = self.find_openings(replace=(self.ACCEPT_LOOPBACK, self.ACCEPT_LOOPBACK + rule))
        self.assertEqual(opening["closed_interfaces"], ["vmbr0"])

    def test_only_the_checksum_of_proxmox_may_lack_a_target(self):
        text = "*filter\n:INPUT DROP [0:0]\n:x - [0:0]\n-A INPUT -j x\n-A x -m comment --comment {}\n"
        policies, rules = audit.parse_iptables_save(text.format('"PVESIG:2gfT1VMkfr0JL6OccRXTGXo+1qk"'))
        self.assertEqual(audit.find_ssh_openings(policies, rules["filter"], [22]), [])
        policies, rules = audit.parse_iptables_save(text.format("other"))
        self.assertRaises(audit.Unknown, audit.find_ssh_openings, policies, rules["filter"], [22])

    def test_any_other_machine_says_that_it_is_not_installed(self):
        audit.find_proxmox_node.cache_clear()
        with mock.patch.object(audit, "is_absent", return_value=True):
            for check in audit.SECTIONS["proxmox"].values():
                self.assertEqual(audit.run_check(check), {"status": "unknown", "reason": "not installed"})


if __name__ == "__main__":
    unittest.main()
