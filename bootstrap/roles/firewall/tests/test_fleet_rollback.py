"""Tests for the undo tool fleet-rollback and for fleet-restore-ssh, with a full disk and with damaged saved states.

They run the real programs in a mount namespace of their own, on the small machine of machine.sh. Needs Linux, and either
user namespaces or sudo without a password.
"""

import os
import pathlib
import subprocess
import unittest

ROLES = pathlib.Path(__file__).parents[2]
MACHINE = pathlib.Path(__file__).with_name("machine.sh")
# With processes of their own too, so that what a test leaves standing still ends with it.
OWN = ["--mount", "--pid", "--fork", "--mount-proc"]
NAMESPACES = (["unshare", "--user", "--map-root-user", *OWN], ["sudo", "-n", "unshare", *OWN])


def find_namespace():
    for command in NAMESPACES:
        mount = [*command, "mount", "-t", "tmpfs", "-o", "size=1m", "test", "/mnt"]
        if subprocess.run(mount, capture_output=True, check=False).returncode == 0:
            return command
    raise RuntimeError("These tests need user namespaces, or sudo without a password, for a file system of their own")


class Undo(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.namespace = find_namespace()

    def run_machine(self, script):
        environment = {
            "TOOL": ROLES / "firewall/files/fleet-rollback", "RESTORE": ROLES / "lockdown/files/fleet-restore-ssh",
        }
        result = subprocess.run(
            [*self.namespace, "env", *(f"{name}={value}" for name, value in environment.items()),
             "bash", "--norc", "-c", f". {MACHINE}\n{script}"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, check=False, cwd="/", env={"PATH": os.environ["PATH"]}, timeout=120,
        )
        self.assertNotIn("disk not full", result.stdout)
        return result.stdout

    def expect(self, script, *expected, missing=()):
        output = self.run_machine(script)
        lines = output.splitlines()
        position = 0
        for line in expected:
            found = next((index for index in range(position, len(lines)) if line in lines[index]), None)
            self.assertIsNotNone(found, f"{line!r} is missing, or not in this order, in:\n{output}")
            position = found
        for text in missing:
            self.assertNotIn(text, output)
        return output

    def expect_same_files(self, script):
        """Everything is as it was before the first change."""
        output = self.run_machine(f"show_files\n{script}\necho AFTER\nshow_files")
        before, after = output.splitlines()[0], output.split("AFTER\n")[1].splitlines()[0]
        self.assertEqual(before, after, output)
        return output

    # --- With space

    def test_undo_puts_everything_back_and_is_over(self):
        output = self.expect_same_files("arm\nclose_ssh\nshow_ssh closed\nfire\necho code $?\nshow_ssh undone\nshow_armed\nshow_last_run\n$undo run")
        self.assertIn("closed: none", output)
        self.assertIn("code 0\nundone: 22 5822\n\"armed\":false\n\"result\":\"restored\" \"saved_state\":\"usable\"", output)
        self.assertIn("no saved state", output)

    def test_confirmation_keeps_the_change_and_the_way_back(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nshow_ssh confirmed\nshow_armed\n$undo confirm\necho code $?\n"
            "fleet-restore-ssh\necho restored $?\nshow_ssh restored\nls /etc/ansible/facts.d | wc -l\n"
            "close_ssh\nfill_disk\nfleet-restore-ssh\necho again $?\nshow_ssh again",
            "confirmed: none", '"armed":false', "code 3", "restored 0", "restored: 22 5822", "0", "again 0", "again: 22 5822",
        )

    def test_says_whether_the_change_was_still_unconfirmed(self):
        last_run = "cat /var/lib/fleet/rollback/last-run.json"
        self.expect(f"arm\nclose_ssh\nfire\n{last_run}", '"result":"restored"', '"was_unconfirmed":true')
        self.expect(f"arm\nclose_ssh\n$undo run $own\n{last_run}", '"result":"restored"', '"was_unconfirmed":true')
        self.expect(f"arm\nclose_ssh\n$undo confirm lockdown\nfleet-restore-ssh\n{last_run}", '"result":"restored"', '"was_unconfirmed":false')
        self.expect(f"arm\nclose_ssh\n$undo confirm lockdown\n$undo run $own\n{last_run}", '"result":"restored"', '"was_unconfirmed":false')
        self.expect(f"arm\nclose_ssh\nfleet-restore-ssh\n{last_run}", '"result":"restored"', '"was_unconfirmed":false')

    # --- Whether SSH is closed afterwards

    CLOSED = "arm\nclose_ssh\n$undo confirm lockdown\narm\n"

    def test_says_when_ssh_is_open_after_the_undo_on_a_closed_machine(self):
        self.expect(
            f"{self.CLOSED}echo 'open -A mine -j ACCEPT' > /run/fake/ssh-now\nfire\necho code $?\nshow_armed\ncat /var/lib/fleet/rollback/last-run.json",
            "the undo ran, and SSH is open to the internet: -A mine -j ACCEPT", "code 0", '"armed":false',
            '"result":"open","failures":0,"saved_state":"usable","ssh":"open to the internet"', missing=["Restored."],
        )
        for silence in ("echo 'unknown no answer' > /run/fake/ssh-now", "rm /usr/local/sbin/fleet-audit", "echo nonsense > /run/fake/ssh-now"):
            with self.subTest(silence):
                self.expect(
                    f"{self.CLOSED}{silence}\nfire\ncat /var/lib/fleet/rollback/last-run.json", "nobody knows whether SSH is open", '"ssh":"not known"',
                    missing=["Restored."],
                )
        self.expect(f"{self.CLOSED}fire\ncat /var/lib/fleet/rollback/last-run.json", "Restored.", '"result":"restored"', '"ssh":"as before"')

    def test_loads_what_it_has_saved_also_when_somebody_writes_meanwhile(self):
        self.expect(
            f"{self.CLOSED}echo 'echo intruder >> /etc/ufw/before.rules' > /run/fake/on-load\nfire\ngrep -c intruder /etc/ufw/before.rules /run/fake/loaded-before",
            "Restored.", "before.rules:0", "loaded-before:0",
        )

    def test_load_remembers_the_scripts_of_the_owner(self):
        script = "printf '#!/bin/sh\\n' > /etc/ufw/before.init\nchmod 750 /etc/ufw/before.init\n"
        record = "echo record: $(cut -d ' ' -f 3 /var/lib/fleet/ufw-loaded)"
        self.expect(f"{script}$undo load\necho code $?\n{record}", "its scripts are known now", "code 0", "record: /etc/ufw/before.init")
        self.expect(
            f"{script}$undo load > /dev/null\necho 'open -A mine' > /run/fake/ssh-now\n$undo load\necho code $?\n{record}\ncat /run/fake/loaded-again",
            "SSH was open to the internet after the load: -A mine. Now what was loaded before is back in memory", "code 1",
            "rules of /usr/local/sbin/iptables-save", "rules of /usr/local/sbin/ip6tables-save", missing=["record: /etc"],
        )
        for answer in ("open -A mine", "unknown no answer"):
            self.expect(
                f"{script}echo '{answer}' > /run/fake/ssh-after-load\nrm -f /run/fake/loaded\n$undo load\necho code $?\nls /run/fake/loaded",
                "nothing was loaded", "code 1", "No such file",
            )
        self.expect(
            f"{script}echo 'echo x >> /etc/ufw/before.init' > /run/fake/on-load\n$undo load\necho code $?\n{record}",
            "was changed meanwhile", "code 1", missing=["record: /etc"],
        )
        self.expect(
            f"{script}echo 'closed, but let in from 10.0.0.0/8' > /run/fake/ssh-now\n$undo load\necho code $?\n{record}",
            "To the internet, SSH is closed, but let in from 10.0.0.0/8.", "code 0", "record: /etc/ufw/before.init",
        )
        self.expect(f"{script}echo 'open -A new' > /run/fake/ssh-since\n$undo load\necho code $?\n{record}", "-A new", "code 1", missing=["record: /etc"])

    SHOW_GUARD = "cat /run/fake/iptables/{iptables,ip6tables}-{mangle-INPUT,raw-PREROUTING,mangle-fleet-load,raw-fleet-load} 2>&1 | sed 's/^/guard: /'\n"

    def test_ssh_stays_closed_during_a_load_by_hand(self):
        """Also when the load is killed, until an undo, the next load or an opening of SSH."""
        jump, drop = "guard: -A INPUT -j fleet-load", "guard: -A fleet-load -p tcp -m addrtype --dst-type LOCAL -m tcp --syn -m multiport --dports 22,5822 -j DROP"
        killed = f"{self.CLOSED}$undo confirm\necho 'kill -9 $(cut -d \" \" -f 4 /proc/$PPID/stat)' > /run/fake/on-load\n$undo load\necho code $?\n{self.SHOW_GUARD}"
        self.expect(killed, "code 137", jump, "guard: -A PREROUTING -j fleet-load", "guard: -A fleet-load -i tailscale0 -j RETURN", drop)
        for after in ("$undo load", "arm\nfire", "$undo open"):
            with self.subTest(after):
                self.expect(f"{killed}{after}\necho NOW\n{self.SHOW_GUARD}", jump, "NOW", "iptables-mangle-fleet-load: No such file", "iptables-raw-fleet-load: No such file")
                self.assertNotIn("fleet-load -p", self.run_machine(f"{killed}{after}\necho NOW\n{self.SHOW_GUARD}").split("NOW")[1])
        # The one that was left is not built again, and it stays when the old rules cannot be put back.
        self.expect(f"{killed}: > /run/fake/log\n$undo load\necho NOW\ngrep -c -- '-N fleet-load' /run/fake/log", "NOW", "0")
        broken = "printf '#!/bin/sh\\nexit 4\\n' > /usr/local/sbin/iptables-restore\necho 'open -A mine' > /run/fake/ssh-now\n"
        self.expect(f"{self.CLOSED}$undo confirm\n{broken}$undo load\n{self.SHOW_GUARD}", "could not be put back, so the chain fleet-load in memory, which keeps SSH closed, stays", jump, drop)
        self.expect(f"{self.CLOSED}$undo confirm\necho MANAGE_BUILTINS=yes > /etc/default/ufw\nrm -f /run/fake/loaded\n$undo load\nls /run/fake/loaded", "MANAGE_BUILTINS", "No such file")
        other = f"{self.CLOSED}$undo confirm\necho Port 2222 >> /etc/ssh/sshd_config\necho 'cat /run/fake/iptables/iptables-mangle-fleet-load' > /run/fake/on-load\n$undo load"
        self.expect(other, "--dports 22,2222,5822")
        # A container can have port 22. In the table raw its connections still look like ones to the machine.
        in_raw = other.replace("iptables-mangle-fleet-load", "iptables-raw-fleet-load").replace("echo Port 2222 >> /etc/ssh/sshd_config\n", "")
        self.expect(in_raw, "--dports 5822 -j DROP", missing=["--dports 22"])
        # A script that opens SSH opens it for nobody. Without public SSH closed there is nothing to keep closed.
        restored = "printf '#!/bin/sh\\nrm -f /run/fake/ssh-now\\n' > /usr/local/sbin/iptables-restore\n"
        opened = f"{self.SHOW_GUARD}{restored}echo 'cat /run/fake/iptables/iptables-mangle-INPUT' > /run/fake/on-load\necho 'open -A mine' > /run/fake/ssh-now\n$undo load\necho NOW\n{self.SHOW_GUARD}"
        self.expect(f"{self.CLOSED}$undo confirm\n{opened}", "-A INPUT -j fleet-load", "A chain in memory kept it closed meanwhile", "NOW", "No such file")
        self.expect(opened, "SSH was open to the internet after the load: -A mine", missing=["-A INPUT -j fleet-load"])
        emptied = f"{self.CLOSED}$undo confirm\necho 'rm -f /run/fake/iptables/*-mangle-*' > /run/fake/on-load\n"
        self.expect(f"{emptied}$undo load", "SSH is closed", "can have been open for a moment")
        # A rule before the chain lets in what it likes, and so does one in the chain.
        for changed in ("iptables -t raw -I PREROUTING -p tcp --dport 5822 -j ACCEPT", "ip6tables -t mangle -I fleet-load -p tcp -j RETURN"):
            with self.subTest(changed):
                self.expect(f"{self.CLOSED}$undo confirm\necho '{changed}' > /run/fake/on-load\n$undo load", "can have been open for a moment", missing=["kept it closed"])
        # Also one that was there before, with the chain of a load that was killed.
        before = f"{killed}rm /run/fake/on-load\niptables -t raw -I PREROUTING -p tcp --dport 5822 -j ACCEPT\necho NOW\n$undo load"
        self.expect(before, "NOW", "can have been open for a moment", missing=["kept it closed"])

    def test_guard_stays_while_something_lets_ssh_in_behind_it(self):
        """A rule that a killed load has left in INPUT. The message says with which commands both go away."""
        rule = "INPUT -p tcp -m tcp --dport 5822 -j ACCEPT"
        left = (
            f"{self.CLOSED}$undo confirm\necho 'kill -9 $(cut -d \" \" -f 4 /proc/$PPID/stat)' > /run/fake/on-load\n$undo load\n"
            f"ip6tables -I {rule}\ntouch /run/fake/keep-direct-rules\necho 'open -P INPUT ACCEPT, then -A {rule}' > /run/fake/ssh-now\necho NOW\n"
        )
        way_out = f"then run sudo ip6tables -D {rule} && sudo fleet-rollback load"
        kept = "guard: -A INPUT -j fleet-load"
        self.expect(f"{left}$undo load\n{self.SHOW_GUARD}", "NOW", way_out, kept)
        self.expect(f"{left}arm\nfire\n{self.SHOW_GUARD}", "NOW", way_out, kept, missing=["the undo ran, and SSH is open"])
        self.expect(f"{left}ip6tables -D {rule}\nrm /run/fake/ssh-now\n$undo load\n{self.SHOW_GUARD}", "NOW", "its scripts are known now", "iptables-raw-fleet-load: No such file")
        # Each family needs the guard. One that is left for IPv6 says nothing about IPv4.
        halved = "rm -f /run/fake/iptables/iptables-{mangle,raw}-*\n"
        self.expect(f"{left}{halved}arm\nfire", "the undo ran, and SSH is open", missing=["keeps SSH closed"])
        unknown = "echo 'unknown no answer' > /run/fake/ssh-now\n"
        self.expect(f"{left}{unknown}arm\nfire\n{self.SHOW_GUARD}", "nobody knows whether SSH is closed without it: no answer", kept)
        # A rule whose text could do something else in a shell is only shown.
        hostile = left.replace("--dport 5822", "--comment $(reboot)")
        self.expect(f"{hostile}$undo load", "then run what takes this rule out of memory")

    # --- The time

    def test_undo_begins_shortly_before_the_deadline(self):
        self.expect(
            "arm\nclose_ssh\nshow_left armed\npass_time 875\nask\nshow_ssh before\nshow_left before\npass_time 10\nask\nshow_ssh after",
            'armed: "seconds_left":900', "before: none", 'before: "seconds_left":25', "after: 22 5822",
        )

    def test_reloads_of_systemd_do_not_move_the_deadline(self):
        # The timer asks every few seconds, whatever systemd counts. No unit holds the time of the wait.
        output = self.run_machine("$undo arm 7 > /dev/null\ncat /etc/systemd/system/fleet-rollback.timer")
        self.assertIn("OnActiveSec=1s\nOnUnitInactiveSec=15s\n", output)

    def test_earlier_reading_of_the_two_clocks_counts(self):
        for change, left in (
            ("set_clock 0", 900), ("set_clock -7200", 900), ("set_clock 7200", 0), ("set_clock 600", 300),
            ("pass_time 600\nset_clock -7200", 300), ("pass_time 600\nset_clock 60", 240), ("pass_time 7200\nset_clock -7200", 0),
            # After a restart only the clock counts, and at the most what the full time leaves since the start.
            ("restart 300", 600), ("restart 1000", 0), ("restart -7200", 880), ("restart -7200\npass_time 700", 180),
            ("restart 300\nrestart 300", 300), ("restart 300\nset_clock 7200", 0),
            ("rm /var/lib/fleet/rollback/deadline", "null"), ("echo nonsense > /var/lib/fleet/rollback/deadline", "null"),
        ):
            with self.subTest(change):
                opened = "after: 22 5822" if left in (0, "null") else "after: none"
                self.expect(
                    f"arm\nclose_ssh\n{change}\nshow_left later\nask\nshow_ssh after", f'later: "seconds_left":{left}', opened,
                )

    def test_undo_runs_after_a_restart_when_the_time_is_over(self):
        self.expect(
            "arm\nclose_ssh\n$undo extend 5\nrestart 120\nask\nshow_ssh started\nshow_left started\npass_time 165\nask\nshow_ssh undone",
            "started: none", 'started: "seconds_left":180', "undone: 22 5822",
        )

    def test_waits_again_on_a_full_disk(self):
        self.expect(
            "arm\nclose_ssh\npass_time 800\nfill_disk\n$undo extend 7\necho code $?\nshow_left again\nfire\nshow_ssh undone",
            "code 0", 'again: "seconds_left":420', "undone: 22 5822",
        )

    def test_waits_again_only_while_it_is_armed(self):
        self.expect("arm\nfire\n$undo extend 5\necho code $?\nshow_armed", "code 3", '"armed":false')

    def test_timer_that_was_left_on_turns_itself_off(self):
        self.expect(
            "arm\n$undo confirm\nsystemctl start fleet-rollback.timer\nask\necho code $?\nsystemctl is-active fleet-rollback.timer\nshow_ssh after",
            "code 0", "inactive", "after: 22 5822",
        )

    def test_pauses_between_the_tries_grow_to_five_minutes(self):
        output = self.run_machine(
            "arm\nclose_ssh\ntouch /run/fake/broken-ufw\npass_time 1000\necho\n"
            "for _ in {1..160}; do if ! ask > /dev/null 2>&1; then printf '%s ' \"$(cut -d. -f1 /proc/uptime)\"; fi; pass_time 15; done\n"
            "echo\nrestart 10\nask 2>/dev/null || echo; echo tried at once\nrm /run/fake/broken-ufw\npass_time 15\nask\nshow_ssh undone"
        )
        tries = [int(word) for word in next(line for line in output.splitlines() if line.startswith("6000 ")).split()]
        pauses = [later - earlier for earlier, later in zip(tries, tries[1:])]
        self.assertEqual(pauses[:7], [15, 30, 60, 120, 240, 300, 300])
        self.assertEqual(set(pauses[5:]), {300})
        self.assertIn("tried at once", output)
        self.assertIn("undone: 22 5822", output)

    # --- With a full disk

    def test_arming_refuses_without_room_and_changes_nothing(self):
        output = self.expect_same_files("fill_disk\n$undo arm\necho code $?\nshow_armed\nls /var/lib/fleet/rollback | wc -l")
        self.assertIn("Nothing was changed", output)
        self.assertIn('code 1\n"armed":false\n0\n', output)

    def test_undo_works_on_a_full_disk(self):
        output = self.expect_same_files("arm\nclose_ssh\nfill_disk\nfire\necho code $?\nshow_ssh undone\nshow_armed\nshow_last_run")
        self.assertIn('code 0\nundone: 22 5822\n"armed":false\n"result":"restored"', output)

    def test_undo_works_when_the_disk_fills_up_while_it_runs(self):
        # The first program that the undo calls after SSH is open fills the disk.
        self.expect_same_files(
            "arm\nclose_ssh\n"
            "sed -i '1a [ -e /etc/filler ] || cat /dev/zero > /etc/filler 2>/dev/null' /usr/local/sbin/iptables\n"
            "fire\necho code $?\n[ -e /etc/filler ] && show_ssh undone"
        )

    def test_restoring_ssh_works_on_a_full_disk(self):
        output = self.expect_same_files(
            "arm\nclose_ssh\n$undo confirm lockdown\nfill_disk\nfleet-restore-ssh\necho code $?\nshow_ssh restored\nshow_armed"
        )
        self.assertIn('code 0\nrestored: 22 5822\n"armed":false', output)

    def test_state_of_an_older_version_is_made_ready(self):
        older = "rm -rf /etc/fleet-rollback $kept/manifest $kept/paths /etc/systemd/system/fleet-rollback*"
        script = f"arm\nclose_ssh\n$undo confirm lockdown\n{older}\n"
        self.expect(
            f"{script}$undo prepare\n$undo prepare\necho second\nfill_disk\nfleet-restore-ssh\necho code $?\nshow_ssh restored",
            "Prepared", "second", "code 0", "restored: 22 5822",
        )
        # Without the preparation SSH is opened at once, and the rest follows when there is space.
        self.expect(
            f"{script}fill_disk\nfleet-restore-ssh\necho code $?\nshow_ssh meanwhile\nshow_armed\nls /run/systemd/system\n"
            "empty_disk\nfire\necho code $?\nshow_ssh restored\nshow_armed",
            "tries again by itself", "code 1", "meanwhile: 5822", '"armed":true', "fleet-rollback.service", "fleet-rollback.timer",
            "code 0", "restored: 22 5822", '"armed":false',
        )

    def test_failed_step_leaves_ssh_open_and_is_tried_again(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/broken-ufw\n$undo run\necho code $?\nshow_ssh meanwhile\nshow_armed\nshow_last_run\n"
            "systemctl is-active fleet-rollback.timer\n$undo arm\n$undo confirm lockdown\necho late $?\n"
            "rm /run/fake/broken-ufw\nfire\necho again $?\nshow_ssh undone\nshow_armed\ncat /run/fake/iptables/*",
            "code 1", "meanwhile: 22 5822", '"armed":true', '"result":"incomplete"', "active", "late 3",
            "again 0", "undone: 22 5822", '"armed":false', missing=["fleet-undo", "locked_down"],
        )

    def test_ssh_that_was_closed_before_is_closed_again(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nrm -rf $own\n$undo arm\necho 'other' > /etc/ufw/user.rules\nshow_ssh changed\n"
            "touch /run/fake/broken-ufw\nfire\nshow_ssh meanwhile\nrm /run/fake/broken-ufw\nfire\nshow_ssh undone\ncat /etc/ufw/user.rules",
            "changed: none", "meanwhile: 5822", "undone: none", "tailnet only",
        )

    # --- With a damaged saved state

    def test_damaged_state_opens_ssh_and_deletes_nothing(self):
        saved = "/var/lib/fleet/rollback/saved"
        for damage in (
            f"rm -r {saved}/files", f"rm {saved}/files/etc/ufw/user.rules", f"echo x >> {saved}/files/etc/ssh/sshd_config",
            f": > {saved}/units", f"rm {saved}/manifest", f": > {saved}/manifest", f"rm {saved}/paths", f"rm {saved}/complete",
            f"rm {saved}/paths {saved}/manifest {saved}/files/etc/default/ufw", f"rm -r {saved}",
        ):
            with self.subTest(damage):
                self.expect(
                    f"arm\nclose_ssh\n{damage}\nshow_ssh closed\nfire\necho code $?\nshow_ssh opened\nshow_armed\nshow_last_run\n"
                    "cat /etc/ssh/sshd_config.d/*.conf /etc/ufw/user.rules",
                    "closed: none", "nothing is put back", "code 4", "opened: 5822", '"armed":false',
                    '"result":"incomplete" "saved_state":"damaged"', "Port 5822", "new", "tailnet only", "--dport 22 ", "--dport 5822 ",
                )

    def test_damaged_state_on_a_full_disk_is_open_now_and_for_good_later(self):
        self.expect(
            "arm\nclose_ssh\nrm -r /var/lib/fleet/rollback/saved/files\nfill_disk\nfire\necho code $?\nshow_ssh meanwhile\nshow_armed\n"
            "cat /etc/ufw/user.rules\nempty_disk\nfire\necho code $?\nshow_ssh opened\nshow_armed\ncat /run/fake/iptables/*",
            "code 1", "meanwhile: 5822", '"armed":true', "tailnet only", "code 4", "opened: 5822", '"armed":false',
            missing=["--comment fleet-undo"],
        )

    def test_restoring_ssh_from_a_missing_or_damaged_state(self):
        for damage in ("rm -r $kept", "rm -r $kept/files/etc/ssh"):
            with self.subTest(damage):
                self.expect(
                    f"arm\nclose_ssh\n$undo confirm lockdown\n{damage}\nfleet-restore-ssh\necho code $?\nshow_ssh restored\nshow_armed",
                    "nothing else was put back", "code 0", "restored: 5822", '"armed":false',
                )

    def test_damaged_spare_is_made_again(self):
        output = self.expect_same_files(
            "arm\nclose_ssh\necho x >> /etc/fleet-rollback/saved/etc/ufw/user.rules\nfire\necho code $?\nshow_ssh undone"
        )
        self.assertIn("code 0\nundone: 22 5822", output)


    # --- Not in the usual order

    def test_confirmation_is_refused_while_the_undo_is_not_finished(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/broken-ufw\nfire\nshow_ssh meanwhile\n$undo confirm\necho code $?\nshow_ssh after\nshow_armed",
            "meanwhile: 22 5822", "code 3", "after: 22 5822", '"armed":true',
        )

    def test_lock_is_for_root_alone(self):
        output = self.run_machine("arm\nstat -c '%n %a %u' /run/fleet-rollback.lock*\necho \"in the folder for all: [$(ls /run/lock)]\"")
        self.assertIn("/run/fleet-rollback.lock 400 0\n/run/fleet-rollback.lock.replace 600 0\n", output)
        self.assertIn("in the folder for all: []", output)

    def test_timer_alone_opens_nothing(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nsystemctl enable fleet-rollback.timer\nsystemctl start fleet-rollback.timer\nrestart 60\nask\n"
            "show_ssh after\nshow_armed\nsystemctl is-active fleet-rollback.timer",
            "after: none", '"armed":false', "inactive",
        )

    def test_systemd_that_does_not_answer_is_no_confirmation(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/silent-systemd\n$undo due\n$undo arm 5 > /dev/null 2>&1\nrm /run/fake/silent-systemd\nshow_armed\nfire\nshow_ssh after",
            '"armed":true', "after: 22 5822",
        )

    def test_power_failure_while_arming_leaves_nothing_that_counts(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nmkdir -p /var/lib/fleet/rollback/saved\ntouch /var/lib/fleet/rollback/saved/{complete,manifest}\n"
            "echo old > /var/lib/fleet/rollback/deadline\nshow_armed\n$undo arm 5\necho code $?\nshow_ssh after\nshow_left after",
            '"armed":false', "code 0", "after: none", '"seconds_left":300',
        )

    def test_power_failure_between_confirming_and_cleaning_up_changes_nothing(self):
        self.expect(
            "arm\nclose_ssh\nsystemctl disable --now fleet-rollback.timer\nshow_armed\nrestart 60\nshow_ssh after\n$undo arm 5\nfire\nshow_ssh undone",
            '"armed":false', "after: none", "undone: none",
        )

    def test_wait_of_an_older_undo_is_not_called_over(self):
        self.expect(
            "arm\nrm /var/lib/fleet/rollback/deadline\n$undo status\n$undo arm 5 firewall",
            '"seconds_left":null', "It is undone by itself, within minutes", missing=["0 seconds"],
        )

    def test_failed_undo_blames_the_disk_only_when_it_is_full(self):
        for disk, said, missing in (("", "The lines before this one say what failed", "The disk is full"), ("fill_disk\n", "The disk is full", "The lines before")):
            with self.subTest(disk=disk):
                self.expect(f"arm\nclose_ssh\n{disk}touch /run/fake/broken-ufw\nfire", said, missing=[missing])

    def test_failed_undo_names_the_rule_that_keeps_ssh_closed(self):
        self.expect(
            "arm\nclose_ssh\nprintf '%s\\n' '-P PREROUTING ACCEPT' '-P INPUT ACCEPT' '-A PREROUTING -p tcp -j DROP' > /run/fake/first\n"
            "sed -i 's/^  -S) /&if [ \"$table\" = mangle ]; then cat \\/run\\/fake\\/first \"$rules\"PREROUTING 2>\\/dev\\/null; exit 0; fi; /' /usr/local/sbin/iptables\n"
            "touch /run/fake/broken-ufw\nfire",
            "SSH is not open", "remove it: iptables -t mangle -A PREROUTING -p tcp -j DROP",
        )

    def test_signal_after_the_mark_does_not_make_a_confirmation_fail(self):
        self.expect(
            "sed -i 's/^  exec 8<&-$/  kill -TERM $$\\n&/' /usr/local/sbin/fleet-rollback\narm\nclose_ssh\n$undo confirm\necho confirm $?\nshow_armed",
            "Confirmed.", "confirm 0", '"armed":false',
        )

    def test_undo_that_has_begun_gets_its_timer_back(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/broken-ufw\nfire\nsystemctl disable --now fleet-rollback.timer\n$undo arm 5\necho code $?\n"
            "systemctl is-active fleet-rollback.timer\nshow_ssh meanwhile",
            "code 1", "active", "meanwhile: 22 5822",
        )

    def test_opening_takes_the_mark_of_the_lockdown_away(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nrm -r $kept\nfleet-restore-ssh\necho code $?\nshow_ssh after\nls /etc/ansible/facts.d | wc -l",
            "code 0", "after: 5822", "0",
        )

    def test_undo_goes_on_when_nobody_reads_what_it_says(self):
        self.expect(
            "arm\nclose_ssh\n$undo run 2>&1 | head -c 1 > /dev/null\nshow_ssh after\nshow_armed\nshow_last_run",
            "after: 22 5822", '"armed":false', '"restored"',
        )

    def test_good_state_is_used_when_another_copy_is_damaged(self):
        output = self.expect_same_files("arm\nclose_ssh\necho x >> $own/files/etc/ufw/user.rules\n$undo run $own\necho code $?\nshow_armed")
        self.assertIn('code 0\n"armed":false', output)

    # --- A state from a version before 0.1.4, and SSH that does not start

    OLDER = "rm -rf /etc/fleet-rollback {0}/manifest {0}/paths\n"
    BEFORE = "arm\nclose_ssh\n$undo confirm lockdown\n" + OLDER.format("$kept")

    def test_older_state_with_broken_ssh_settings_goes_back_to_the_ones_that_work(self):
        for restore in ("fleet-restore-ssh", "$undo run $kept"):
            with self.subTest(restore=restore):
                self.expect(
                    self.BEFORE + "echo broken >> $kept/files/etc/ssh/sshd_config.d/00-fleet.conf\n" + restore + "\nshow_ssh after\nshow_armed\n"
                    "sshd -t && echo valid\nls /etc/ssh/sshd_config.d\n$undo status",
                    "SSH does not work with the settings saved in", "SSH is open", "after: 5822", '"armed":false', "valid", "00-fleet.conf", "10-added.conf",
                    '"ssh":"open"',
                )

    MAIN_SETTINGS = (
        "printf '%s\\n' '# This is the sshd server system-wide configuration file.' 'Include /etc/ssh/sshd_config.d/*.conf' "
        "'KbdInteractiveAuthentication no' 'UsePAM yes' '# The rest' 'Subsystem sftp internal-sftp' > /etc/ssh/sshd_config\n"
        "echo 'PasswordAuthentication no' > /etc/ssh/sshd_config.d/20-keys.conf\n"
    )

    def test_older_state_with_ssh_settings_that_were_cut_off_changes_none(self):
        for size in (0, 20, 90, 130, 165):
            for restore in ("fleet-restore-ssh", "$undo run $kept"):
                with self.subTest(size=size, restore=restore):
                    self.expect(
                        self.MAIN_SETTINGS + self.BEFORE + f"truncate -s {size} $kept/files/etc/ssh/sshd_config\ncp /etc/ssh/sshd_config /run/live\n{restore}\n"
                        "echo code $?\nshow_ssh after\ncmp /run/live /etc/ssh/sshd_config && echo same\nshow_armed\n$undo status",
                        "SSH is open. The other settings", "after: 5822", "same", '"armed":false', '"result":"incomplete"', '"ssh":"open"', missing=["Restored."],
                    )

    def test_older_state_that_lacks_one_thing_is_not_used(self):
        whole = (
            "Include /etc/ssh/sshd_config.d/*.conf", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "UsePAM yes",
            "PermitRootLogin no", "AllowUsers alice", "Subsystem sftp internal-sftp",
        )
        write = "printf '%s\\n' {} > {}/etc/ssh/sshd_config\n"
        start = write.format(" ".join(f"'{line}'" for line in whole), "") + self.BEFORE
        for lacks in (None, "Include", "UsePAM", "AllowUsers", "Subsystem", "Port"):
            with self.subTest(lacks=lacks):
                lines = " ".join(f"'{line}'" for line in whole if not line.startswith(str(lacks)))
                change = "fleet_file 2222 > $kept/files/etc/ssh/sshd_config.d/00-fleet.conf\n" if lacks == "Port" else ""
                self.expect(
                    start + write.format(lines, "$kept/files") + change + "fleet-restore-ssh\nshow_ssh after\ngrep -c . /etc/ssh/sshd_config",
                    *(("SSH would be weaker", "after: 5822") if lacks else ("Restored.", "after: 22 5822")), "7", missing=["Restored."] if lacks else [],
                )

    def test_older_state_is_judged_also_when_nothing_of_ssh_runs(self):
        self.expect(
            self.MAIN_SETTINGS + self.BEFORE + "sed -i 's/^files=/[ -d \\/run\\/sshd ] || exit 255\\n&/' /usr/local/sbin/sshd\n"
            "mkdir -p $kept/files/etc/ansible/facts.d\ncp /etc/ansible/facts.d/fleet_lockdown.fact $kept/files/etc/ansible/facts.d/\n"
            "echo 'PasswordAuthentication yes' > $kept/files/etc/ssh/sshd_config.d/00-early.conf\nrm -rf /run/sshd\n$undo run $kept\nsshd -T | grep -m 1 PasswordAuth",
            "SSH would be weaker", "PasswordAuthentication no", missing=["Restored."],
        )

    def test_refused_state_leaves_the_firewall_on(self):
        self.expect(
            self.MAIN_SETTINGS + self.BEFORE + "echo ENABLED=no > $kept/files/etc/ufw/ufw.conf\ntruncate -s 90 $kept/files/etc/ssh/sshd_config\n"
            ": > /run/fake/log\nfleet-restore-ssh\ngrep -c force-stop /run/fake/log\ncat /etc/ufw/ufw.conf",
            "SSH is open", "0", "ENABLED=yes",
        )

    def test_older_state_does_not_turn_passwords_on(self):
        self.expect(
            self.MAIN_SETTINGS + self.BEFORE + "echo 'PasswordAuthentication yes' > $kept/files/etc/ssh/sshd_config.d/00-early.conf\nfleet-restore-ssh\n"
            "echo code $?\nshow_ssh after\nsshd -T | grep -m 1 PasswordAuth",
            "SSH would be weaker", "SSH is open. The other settings", "after: 5822", "PasswordAuthentication no", missing=["Restored."],
        )

    def test_older_state_with_whole_ssh_settings_is_restored(self):
        self.expect(
            self.MAIN_SETTINGS + self.BEFORE + "echo 'PermitRootLogin no' > /etc/ssh/sshd_config.d/00-fleet.conf\n"
            "echo 'PermitRootLogin prohibit-password' >> $kept/files/etc/ssh/sshd_config\nfleet-restore-ssh\necho code $?\nshow_ssh after",
            "Restored.", "code 0", "after: 22 5822",
        )

    def test_broken_ssh_settings_are_not_tried_again(self):
        self.expect(
            "arm\nclose_ssh\necho broken >> /var/lib/fleet/rollback/saved/files/etc/ssh/sshd_config.d/00-fleet.conf\n"
            + self.OLDER.format("/var/lib/fleet/rollback/saved") + "touch /run/fake/hung-ufw\nhurry\nfire\necho code $?\nshow_ssh meanwhile\n"
            "$undo status\nfire 2>&1 | grep -c 'does not work'\nrm /run/fake/hung-ufw\nfire\necho code $?\nshow_ssh after\nshow_armed\nsshd -t && echo valid",
            "does not work", "code 1", "meanwhile: 5822", '"ssh":"open until the next restart"', "0", "code 4", "after: 5822", '"armed":false', "valid",
        )

    def test_broken_ssh_settings_on_a_full_disk(self):
        self.expect(
            "echo broken >> /etc/ssh/sshd_config.d/00-fleet.conf\narm\necho 'Port 5822' > /etc/ssh/sshd_config.d/00-fleet.conf\n"
            "echo 'tailnet only' > /etc/ufw/user.rules\nufw-init start\nfill_disk\nfire\nshow_ssh meanwhile\nsshd -t && echo valid\n"
            "empty_disk\nfire\nshow_ssh after\nshow_armed",
            "does not work", "meanwhile: 5822", "valid", "after: 5822", '"armed":false',
        )

    def test_without_any_settings_that_work_ssh_gets_small_ones(self):
        for disk in ("", "fill_disk\n"):
            with self.subTest(disk=disk):
                self.expect(
                    self.BEFORE + "echo broken >> $kept/files/etc/ssh/sshd_config\necho broken >> /etc/ssh/sshd_config\nsystemctl stop ssh.service\n" + disk
                    + "fleet-restore-ssh\nshow_ssh after\ncat /etc/ssh/sshd_config\nsshd -t && echo valid",
                    "logins with a key only", "after: 22 5822", "PermitRootLogin prohibit-password", "PasswordAuthentication no", "valid", missing=["Include"],
                )

    def test_nothing_says_open_while_ssh_does_not_listen(self):
        self.expect(
            "arm\nclose_ssh\nsystemctl stop ssh.service\ntouch /run/fake/broken-ssh.service\nfire\necho code $?\n$undo status\nshow_ssh meanwhile\n"
            "rm /run/fake/broken-ssh.service\nfire\nshow_ssh after\n$undo status",
            "SSH is not open", "code 1", '"armed":true', '"ssh":"not open"', "meanwhile: none", "after: 5822", '"ssh":"open"',
            missing=["SSH is open until"],
        )

    def test_older_state_removes_nothing_that_it_lacks(self):
        self.expect(
            "echo six > /etc/ufw/user6.rules\necho six > /etc/ufw/after6.rules\n" + self.BEFORE
            + "rm $kept/files/etc/ufw/{user6,after6}.rules\nfleet-restore-ssh\necho code $?\nshow_ssh after\n"
            "ls /etc/ssh/sshd_config.d\nls /etc/ufw\nls /etc/ansible/facts.d | wc -l",
            "code 0", "after: 22 5822", "10-added.conf", "after6.rules", "user6.rules", "0",
        )

    def test_older_state_adds_and_replaces(self):
        for prepare in ("", "$undo prepare\n"):
            with self.subTest(prepare=prepare):
                self.expect(
                    self.BEFORE + prepare + "rm -r /etc/ssh/sshd_config.d\nfleet-restore-ssh\necho code $?\nshow_ssh after\nls /etc/ssh/sshd_config.d\n"
                    "ls /etc/systemd/system/ssh.socket.d\nshow_last_run",
                    "code 0", "after: 22 5822", "00-fleet.conf", "listen.conf", '"restored"',
                )

    def test_damage_from_before_the_manifest_is_not_made_true_by_it(self):
        self.expect(
            self.BEFORE + "rm -r $kept/files/etc/ssh/sshd_config.d\n$undo prepare\nls $kept\nfleet-restore-ssh\nls /etc/ssh/sshd_config.d",
            "is damaged", "SSH is open. The other settings", "00-fleet.conf", missing=["Prepared", "manifest", "Restored."],
        )

    def test_older_state_whose_fleet_file_is_damaged_is_not_used(self):
        root_login = "echo 'PermitRootLogin yes' >> /etc/ssh/sshd_config\n"
        file = "$kept/files/etc/ssh/sshd_config.d/00-fleet.conf"
        damages = {
            "empty": f": > {file}", "ports only": f"truncate -s 18 {file}", "one port": f"sed -i '2,$d' {file}",
            "no end": f"sed -i '$d' {file}", "cut in the last line": f"truncate -s -4 {file}", "gone": f"rm {file}",
            "zeros": f"size=$(stat -c %s {file}); : > {file}; truncate -s $size {file}",
        }
        # What 0.1.4 did: it wrote a manifest for a state that was damaged already.
        prepare_before = "sed 's/^is_older_fleet_file_whole() {/&\\n  return 0/' /usr/local/sbin/fleet-rollback > /usr/local/sbin/before\nbash /usr/local/sbin/before prepare\n"
        for damage, command in damages.items():
            for prepare, says in (("", "SSH"), ("$undo prepare\n", "is damaged"), (prepare_before, "Prepared")):
                with self.subTest(damage=damage, prepare=prepare):
                    self.expect(
                        root_login + self.BEFORE + command + "\n" + prepare + "cp /etc/ssh/sshd_config.d/00-fleet.conf /run/live\nfleet-restore-ssh\n"
                        "show_ssh after\ncmp /run/live /etc/ssh/sshd_config.d/00-fleet.conf && echo same\nsshd -T | grep -m 1 PermitRootLogin\nshow_armed\nshow_last_run",
                        says, "SSH is open. The other settings", "after: 5822", "same", "PermitRootLogin no", '"armed":false',
                        '"result":"incomplete" "saved_state":"damaged"', missing=["Restored.", "PermitRootLogin yes"],
                    )

    def test_waiting_older_state_with_a_damaged_fleet_file_is_not_used(self):
        saved = "/var/lib/fleet/rollback/saved"
        self.expect(
            "arm\nclose_ssh\n" + self.OLDER.format(saved) + f": > {saved}/files/etc/ssh/sshd_config.d/00-fleet.conf\nfire\nshow_ssh after\nshow_last_run",
            "SSH is open. The other settings", "after: 5822", '"result":"incomplete" "saved_state":"damaged"', missing=["Restored."],
        )

    def test_older_state_does_not_let_root_in_further(self):
        # Without a file of Fleet, neither now nor in the saved state.
        start = "echo 'PermitRootLogin {}' > /etc/ssh/sshd_config.d/20-root.conf\n"
        remove = "rm /etc/ssh/sshd_config.d/00-fleet.conf $kept/files/etc/ssh/sshd_config.d/00-fleet.conf\necho 'PermitRootLogin {}' > /etc/ssh/sshd_config.d/20-root.conf\n"
        for before, now, is_used in (("yes", "no", False), ("yes", "prohibit-password", False), ("prohibit-password", "without-password", True), ("no", "yes", True)):
            with self.subTest(before=before, now=now):
                self.expect(
                    start.format(before) + "echo 'Port 5822' >> /etc/ssh/sshd_config\n" + self.BEFORE + remove.format(now) + "fleet-restore-ssh\nsshd -T | grep -m 1 PermitRootLogin",
                    "Restored." if is_used else "SSH would be weaker", f"PermitRootLogin {before if is_used else now}",
                    missing=[] if is_used else ["Restored."],
                )
        # Gone, and not only stricter.
        self.expect(
            "echo 'PermitRootLogin yes' > /etc/ssh/sshd_config.d/20-root.conf\necho 'Port 5822' >> /etc/ssh/sshd_config\n" + self.BEFORE
            + remove.format("yes") + "echo > $kept/files/etc/ssh/sshd_config.d/20-root.conf\nfleet-restore-ssh\nsshd -T | grep -m 1 PermitRootLogin",
            "SSH would be weaker", "PermitRootLogin yes", missing=["Restored."],
        )

    # --- Something else that stands still

    def test_stuck_run_does_not_keep_ssh_closed(self):
        for command in ("extend 2", "arm 2"):
            with self.subTest(command=command):
                output = self.expect_same_files(
                    f"arm\nclose_ssh\nstick {command}\nshow_ssh closed\npass_time 1000\nwithin 25 ask\nshow_ssh undone\nshow_armed\nshow_stuck\n"
                    "show_last_run\ncat /run/fake/iptables/*"
                )
                for line in ("closed: none", "so this does not wait for it. SSH is open now", "in time, code 0", "undone: 22 5822", '"armed":false', "stuck: ended", '"restored"'):
                    self.assertIn(line, output)
                self.assertNotIn("--comment fleet-undo", output)

    def test_stuck_run_does_not_keep_a_proxmox_node_closed(self):
        self.expect(
            "become_proxmox > /dev/null 2>&1\n$undo arm 5\nclose_proxmox\nstick extend 5\nshow_ssh closed\npass_time 1000\nwithin 25 ask\nshow_ssh undone\n"
            "systemctl is-active pve-firewall.service\nshow_armed",
            "closed: none", "in time, code 0", "undone: 22 5822", "active", '"armed":false',
        )

    def test_proxmox_firewall_that_does_not_stop_keeps_nothing_closed(self):
        self.expect(
            "become_proxmox > /dev/null 2>&1\n$undo arm 5\nclose_proxmox\ntouch /run/fake/unstoppable-pve-firewall.service\nfire\necho code $?\n"
            "show_ssh meanwhile\n$undo status\nrm /run/fake/unstoppable-pve-firewall.service\nfire\nshow_ssh undone\nshow_armed\ncat /run/fake/iptables/*",
            "code 1", "meanwhile: 22 5822", '"ssh":"open until the next restart"', "undone: 22 5822", '"armed":false', missing=["-j ACCEPT"],
        )

    def test_opening_stays_between_two_tries_after_another_run_has_opened_beside(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/broken-ufw\nfire\nshow_ssh failed\necho 'fleet-rollback run (process 1)' > /run/fleet-rollback.blocked\nask\nshow_ssh between\n"
            "rm /run/fake/broken-ufw\nfire\nshow_ssh undone\nshow_armed\ncat /run/fake/iptables/*",
            "failed: 22 5822", "between: 22 5822", "undone: 22 5822", '"armed":false', missing=["fleet-undo"],
        )

    def test_confirmation_during_an_opening_beside_leaves_nothing_open(self):
        self.expect(
            "arm\nclose_ssh\nprintf '#!/bin/bash\\nsleep 2\\n' > /usr/local/sbin/sync\n"
            "mv /usr/local/sbin/ip6tables /usr/local/sbin/slow\nsed -i 's/${0##\\*\\/}/ip6tables/g' /usr/local/sbin/slow\n"
            "printf '#!/bin/bash\\n[[ \" $* \" != *\" -I \"* ]] || sleep 2\\nexec /usr/local/sbin/slow \"$@\"\\n' > /usr/local/sbin/ip6tables\n"
            "chmod 755 /usr/local/sbin/ip6tables\n$undo confirm lockdown &\nsleep 0.5\npass_time 1000\nask\nwait\nshow_armed\ncat /run/fake/iptables/*\necho end",
            "Confirmed", '"armed":false', "end", missing=["fleet-undo"],
        )

    def test_files_that_worked_survive_an_undo_that_was_cut_off(self):
        self.expect(
            "echo broken >> /etc/ssh/sshd_config.d/00-fleet.conf\narm\nprintf 'Port 5822\\n#good\\n' > /etc/ssh/sshd_config.d/00-fleet.conf\n"
            "mkdir -p /etc/fleet-rollback/replaced\nmv /etc/ssh/sshd_config.d /etc/fleet-rollback/replaced/%etc%ssh%sshd_config.d\n"
            "fire\nfire\nshow_armed\ncat /etc/ssh/sshd_config.d/00-fleet.conf",
            '"armed":false', "#good",
        )

    def test_settings_from_before_the_smallest_ones_are_kept(self):
        self.expect(
            "echo 'my own settings' >> /etc/ssh/sshd_config\narm\nsystemctl stop ssh.service\nsed -i '2i [ \"$1\" != -t ] || exit 255' /usr/local/sbin/sshd\n"
            "fire\nfire\ncat /var/lib/fleet/rollback/sshd_config.refused",
            "my own settings",
        )

    def test_state_with_another_port_of_ssh_is_restored(self):
        self.expect(
            "printf 'Port 2222\\n' > /etc/ssh/sshd_config.d/00-fleet.conf\nbecome_proxmox > /dev/null 2>&1\n$undo arm 5\nclose_proxmox\nfire\necho code $?\nshow_armed\ncat /etc/pve/firewall/cluster.fw",
            "code 0", '"armed":false', "enable: 1", "22/tcp",
        )

    # --- A rule of somebody else that refuses SSH

    DAMAGED = "echo x >> /var/lib/fleet/rollback/saved/files/etc/ssh/sshd_config\n"
    REFUSAL = "-p tcp -m multiport --dports 22,5822"

    def test_refusal_in_ufw_does_not_beat_the_way_in(self):
        for restore, code in (("fire", 4), ("fleet-restore-ssh", 0)):
            with self.subTest(restore=restore):
                self.expect(
                    f"arm\nclose_ssh\n{self.DAMAGED}echo x >> $kept/files/etc/ssh/sshd_config\n"
                    f"for family in '' 6; do echo '-A ufw'$family'-user-input {self.REFUSAL} -j DROP' > /etc/ufw/user$family.rules; done\nufw-init start\n"
                    f"{restore}\necho code $?\nshow_ssh after\nshow_armed\n$undo status\ncat /run/fake/iptables/*\nrestart 5\nufw-init start\nshow_ssh restarted",
                    f"code {code}", "after: 5822", '"armed":false', '"ssh":"open"', "restarted: 5822", missing=["fleet-undo"],
                )

    def test_refusal_that_cannot_be_passed_keeps_the_opening_and_is_named(self):
        for place, name, away in (
            (f"sed -i '1i -A ufw-before-input {self.REFUSAL} -j DROP' /etc/ufw/before.rules; ufw-init start", "iptables -A ufw-before-input", "sed -i /multiport/d /etc/ufw/before.rules; ufw-init start"),
            (f"sed -i '1i -A ufw6-before-input {self.REFUSAL} -j DROP' /etc/ufw/before6.rules", "ip6tables -A ufw6-before-input", "sed -i /multiport/d /etc/ufw/before6.rules"),
            (f"iptables -I INPUT {self.REFUSAL} -j REJECT", "iptables -A INPUT", f"iptables -D INPUT {self.REFUSAL} -j REJECT"),
        ):
            with self.subTest(place=place):
                self.expect(
                    f"arm\nclose_ssh\n{self.DAMAGED}{place}\nfire\necho code $?\nshow_ssh meanwhile\nshow_armed\n$undo status\n{away}\nfire\nshow_ssh after\nshow_armed",
                    f"remove it: {name} {self.REFUSAL}", "code 1", "meanwhile: 5822", '"armed":true', '"ssh":"open until the next restart"',
                    "after: 5822", '"armed":false',
                )

    def test_usable_state_from_before_the_lockdown_opens_ssh_past_a_later_refusal(self):
        self.expect(
            f"arm\nclose_ssh\n$undo confirm lockdown\niptables -I INPUT {self.REFUSAL} -j REJECT\ntouch /run/fake/keep-direct-rules\nfleet-restore-ssh\necho code $?\n"
            f"show_ssh meanwhile\nshow_armed\niptables -D INPUT {self.REFUSAL} -j REJECT\nfire\nshow_ssh after\nshow_armed",
            "remove it: iptables -A INPUT", "code 1", "meanwhile: 22 5822", '"armed":true', "after: 22 5822", '"armed":false',
        )

    def test_rules_that_are_not_about_everybody_are_no_refusal(self):
        rules = "\n".join([
            "-A ufw-before-input -s 192.0.2.7/32 -p tcp --dport 5822 -j DROP", "-A ufw-before-input -m conntrack --ctstate INVALID -j DROP",
            "-A ufw-before-input -j ufw-not-local", "-A ufw-not-local -m addrtype --dst-type LOCAL -j RETURN", "-A ufw-not-local -j DROP",
            "-A ufw-before-input -p udp -m udp --dport 5822 -j DROP", "-A ufw-before-input -p tcp -m multiport --dports 100:200,5823 -j DROP",
            "-A ufw-before-input ! -i lo -p tcp -m tcp ! --dport 1:6000 -j DROP",
            "-A ufw-before-input -p tcp -m tcp --tcp-flags FIN,SYN,RST,PSH,ACK,URG NONE -j DROP",
            "-A ufw-before-input -p tcp -m tcp ! --tcp-flags FIN,SYN,RST,ACK SYN -m conntrack --ctstate NEW -j DROP",
            "-A ufw-before-input -p tcp -m tcp --tcp-flags SYN,RST SYN,RST -j DROP", "-A ufw-before-input -p tcp ! --syn -j DROP",
            "-A ufw-before-input -f -j DROP", "-A ufw-before-input -p tcp -m tcpmss ! --mss 536:65535 -j DROP",
            "-A ufw-before-input -m iprange --src-range 192.0.2.4-192.0.2.9 -j DROP", "-A ufw-before-input -i wg0 -p tcp --dport 5822 -j DROP",
            "-A ufw-before-input -d 192.0.2.77/32 -p tcp --dport 5822 -j DROP", "-A ufw-before-input -m addrtype --src-type BROADCAST -j DROP",
            "-A ufw-before-input -m set --match-set banned src -j DROP", "-A ufw-before-input -m recent --update --seconds 30 --hitcount 6 --name x --mask 255.255.255.255 --rsource -j DROP",
            "-A ufw-before-input -m recent --set --name x --mask 255.255.255.255 --rsource",
            "-A ufw-before-input ! -i lo -d 127.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable", "-A ufw-before-input -d 224.0.0.0/4 -j DROP",
            "-A ufw-before-input ! -s 127.0.0.0/8 -d 127.0.0.0/8 -j DROP", "-A ufw-before-input -j DROP -p udp",
            "-A ufw-before-input -p tcp -m set --match-set banned src,dst -j DROP",
            "-A ufw-before-input -p tcp --syn -j flood", "-A flood -m limit --limit 5/sec --limit-burst 20 -j RETURN", "-A flood -j DROP", "-A ufw-before-input -d 100.64.0.9/32 -p tcp --dport 5822 -j DROP", '-A ufw-before-input -p icmp -m comment --comment "x -j DROP" -j ACCEPT',
        ])
        self.expect(
            f"arm\nclose_ssh\n{self.DAMAGED}cat - /etc/ufw/before.rules > /run/new <<'X'\n{rules}\nX\ncp /run/new /etc/ufw/before.rules\nufw-init start\nfire\necho code $?\nshow_ssh after\nshow_armed",
            "code 4", '"armed":false',
        )

    def test_rules_that_refuse_nearly_everybody_are_in_the_way(self):
        for rule in (
            "-A ufw-before-input -p tcp --dport 5822 -m set ! --match-set home src -j DROP",
            "-A ufw-before-input -p tcp --dport 5822 -m recent ! --rcheck --seconds 30 --name x --rsource -j DROP",
            "-A ufw-before-input -i eth+ -p tcp --dport 5822 -j DROP", "-A ufw-before-input -d 192.0.2.5/32 -p tcp --dport 5822 -j DROP",
            "-A ufw-before-input -p tcp -m tcp --tcp-flags FIN,SYN,RST,ACK SYN -j DROP", "-I ufw-before-input -p tcp --dports ssh,5822 -j DROP",
            "-A ufw-before-input -p tcp -m set --match-set closed dst -j DROP", "-A ufw-before-input -d 192.0.2.0/24 -p tcp --dport 5822 -j DROP",
            "-A ufw-before-input -p tcp --dport 5822 -j home\n-A home ! -s 198.51.100.0/24 -j RETURN\n-A home -j ACCEPT\n-A ufw-before-input -p tcp --dport 5822 -j DROP",
            "-A ufw-before-input -j ACCEPT -i tailscale0\n-A ufw-before-input -p tcp --dport 5822 -j DROP",
            "-A ufw-before-input -p tcp --dport 5822 -j DROP\n-I ufw-before-input 2 -p tcp --dport 5822 -j ACCEPT",
            '-A ufw-before-input -m comment --comment "see \\"a -j ACCEPT b\\"" -s 198.51.100.1/32 -j ACCEPT\n-A ufw-before-input -p tcp --dport 5822 -j DROP',
        ):
            with self.subTest(rule=rule):
                self.expect(
                    f"arm\nclose_ssh\n{self.DAMAGED}cat - /etc/ufw/before.rules > /run/new <<'X'\n{rule}\nX\ncp /run/new /etc/ufw/before.rules\nufw-init start\nfire\necho code $?\nshow_armed",
                    "remove it: iptables -A ufw-before-input", "code 1", '"armed":true',
                )

    def test_card_of_a_machine_without_ipv4_is_known(self):
        self.expect(
            f"touch /run/fake/only-ipv6\narm\nclose_ssh\n{self.DAMAGED}sed -i '1i -A ufw-before-input -i eth1 -j DROP' /etc/ufw/before.rules\nufw-init start\nfire\necho code $?\nshow_armed",
            "code 4", '"armed":false',
        )

    def test_failed_arming_leaves_the_timer_that_takes_an_opening_away(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\niptables -I INPUT -p tcp -m multiport --dports 22,5822 -m comment --comment fleet-undo -j ACCEPT\n"
            "echo x > /run/fleet-rollback.blocked\nmv /usr/local/sbin/iptables /run/real\nprintf '#!/bin/bash\\nexit 1\\n' > /usr/local/sbin/iptables\nchmod 755 /usr/local/sbin/iptables\n"
            "touch /run/fake/hung-disk\n$undo arm 5\nshow_armed\nsystemctl is-active fleet-rollback.timer\nmv /run/real /usr/local/sbin/iptables\nrm /run/fake/hung-disk\n"
            "$undo due\ncat /run/fake/iptables/*\necho end",
            '"armed":false', "active", "end", missing=["fleet-undo"],
        )

    def test_table_after_the_rules_of_ufw_hides_nothing(self):
        self.expect(
            f"arm\nclose_ssh\n{self.DAMAGED}printf '*nat\\n-A POSTROUTING -j MASQUERADE\\nCOMMIT\\n' >> /etc/ufw/before.rules\nufw-init start\nfire\necho code $?\nshow_armed",
            "code 4", '"armed":false',
        )

    def test_emptied_chains_are_loaded_again(self):
        self.expect(
            f"arm\nclose_ssh\n{self.DAMAGED}ufw allow 22/tcp\nufw allow 5822/tcp\nufw-init start\ntouch /run/fake/flushed\nshow_ssh flushed\nfire\necho code $?\nshow_ssh after\nshow_armed\ncat /run/fake/iptables/*",
            "flushed: none", "code 4", "after: 5822", '"armed":false', missing=["fleet-undo"],
        )

    def test_opening_that_could_not_be_removed_is_tried_again(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\niptables -I INPUT -p tcp -m multiport --dports 22,5822 -m comment --comment fleet-undo -j ACCEPT\n"
            "echo x > /run/fleet-rollback.blocked\ntouch /run/fake/locked-iptables\nmv /usr/local/sbin/iptables /run/real\n"
            "printf '#!/bin/bash\\nexit 1\\n' > /usr/local/sbin/iptables\nchmod 755 /usr/local/sbin/iptables\n$undo due\nsystemctl is-active fleet-rollback.timer\n"
            "mv /run/real /usr/local/sbin/iptables\nrm /run/fake/locked-iptables\n$undo due\nsystemctl is-active fleet-rollback.timer\ncat /run/fake/iptables/*\necho end",
            "This is tried again", "active", "inactive", "end", missing=["fleet-undo"],
        )

    def test_leftover_opening_does_not_make_a_state_armed_before_its_deadline(self):
        self.expect(
            "echo x > /run/fleet-rollback.blocked\nsystemctl enable --now fleet-rollback.timer\n"
            "mv /usr/local/sbin/sync /run/sync\nprintf '#!/bin/bash\\nfleet-rollback status >> /run/seen\\nexec /run/sync \"$@\"\\n' > /usr/local/sbin/sync\nchmod 755 /usr/local/sbin/sync\n"
            "$undo arm 5\ngrep -c . /run/seen > /dev/null && grep -o '\"armed\":[a-z]*' /run/seen | sort -u\necho end\nshow_armed",
            '"armed":false', "end", '"armed":true',
        )

    def test_file_that_was_put_back_once_is_not_lost(self):
        self.expect(
            "eval \"$(sed -n '/^exists() {/p;/^put_back() {/,/^}/p' /usr/local/sbin/fleet-rollback)\"\nREPLACED=/run/a REPLACED_IN_MEMORY=/run/b ABSENT=absent\nmkdir -p /run/a /run/b\n"
            "echo mine > /run/file\nput_back /run/file\ncat /run/file\nln -s nowhere /run/a/%run%link\nput_back /run/link\nput_back /run/link\nreadlink /run/link",
            "mine", "nowhere",
        )

    def test_path_that_was_absent_is_absent_again_after_a_cut_off_undo(self):
        self.expect(
            "mkdir -p /etc/systemd/system/ssh.service.d\necho bad > /etc/systemd/system/ssh.service.d/bad.conf\narm\n"
            "mkdir -p /etc/fleet-rollback/replaced\n: > /etc/fleet-rollback/replaced/absent%etc%systemd%system%ssh.service.d\n"
            "touch /run/fake/broken-ssh.service\nsystemctl stop ssh.service\nfire\n[ -e /etc/systemd/system/ssh.service.d ] || echo gone\nls /etc/fleet-rollback/replaced | wc -l",
            "SSH does not work", "gone", "0",
        )

    def test_ssh_is_open_while_the_stuck_run_cannot_be_ended(self):
        # As with a process that waits inside the kernel: no signal ends it.
        self.expect(
            "arm\nclose_ssh\nstick extend 2\npass_time 1000\nkill() { [ \"$1\" = -0 ]; }\nexport -f kill\n"
            "within 30 ask\nshow_ssh undone\nshow_armed\n$undo status\nunset -f kill\nshow_stuck",
            "so this does not wait for it. SSH is open now", "in time, code 0", "undone: 22 5822", '"armed":false', "stuck: there",
        )

    def test_stuck_undo_is_replaced_by_the_next_one(self):
        self.expect(
            "arm\nclose_ssh\npass_time 1000\nstick due\npass_time 130\nwithin 25 ask\nshow_ssh undone\nshow_armed\nshow_stuck",
            "in time, code 0", "undone: 22 5822", '"armed":false', "stuck: ended",
        )

    def test_opening_is_taken_back_when_the_holder_has_confirmed(self):
        # It was not stuck after all: it goes on while the timer waits for it.
        self.expect(
            "arm\nclose_ssh\nstick confirm\npass_time 1000\n(sleep 4; for id in $(pgrep -f '^sleep 1000$'); do kill \"$id\"; done; kill -CONT \"$stuck\") &\n"
            "echo fleet > /run/fleet-rollback.blocked\nfor program in iptables ip6tables; do $program -I INPUT -p tcp -m multiport --dports 22,5822 "
            "-m comment --comment fleet-undo -j ACCEPT; done\nshow_ssh meanwhile\nwithin 25 ask\nask\nshow_ssh after\nshow_armed\nls /run",
            "meanwhile: 5822", "in time, code 0", "after: none", '"armed":false', missing=["fleet-rollback.blocked"],
        )

    def test_lock_of_a_container_is_not_ours(self):
        self.expect(
            "arm\nclose_ssh\nunshare --mount bash -c 'mount -t tmpfs -o size=1m test /run; exec 9> /run/fleet-rollback.lock; flock 9; echo held; exec sleep 60' &\n"
            "other=$!\nsleep 1\nstick extend 2\npass_time 1000\nask\nshow_ssh undone\nkill -0 $other && echo container goes on\nkill $other",
            "held", "undone: 22 5822", "container goes on",
        )

    HOLD = "exec 9<> $folder/fleet-rollback.lock; flock 9; echo held; exec sleep 60"

    def hold_in_container(self, before=""):
        """As with "docker run -v /run:/host/run": the same file, under another name, in another mount namespace."""
        return (
            "mkdir -p /etc/host\nfolder=/etc/host unshare --mount bash -c '" + before + "mount --bind /run /etc/host; umount -l /run; " + self.HOLD + "' &\n"
            "other=$!\nsleep 1\n"
        )

    def test_holder_that_has_the_lock_under_another_name(self):
        for command in ("ask", "fleet-restore-ssh"):
            with self.subTest(command=command):
                self.expect(
                    "arm\nclose_ssh\n" + ("$undo confirm lockdown\n" if command != "ask" else "") + self.hold_in_container() +
                    f"pass_time 1000\nwithin 25 {command}\nshow_ssh undone\nshow_armed\nkill -0 $other 2>/dev/null || echo other ended",
                    "held", "a program that has the lock of fleet-rollback does not end, so this does not wait for it. SSH is open now", "(process ", "in a container or another namespace)",
                    "Restored.", "in time, code 0", "undone: 22 5822", '"armed":false', "other ended",
                )

    def test_holder_that_nobody_can_end(self):
        for from_closed in (False, True):
            with self.subTest(from_closed=from_closed):
                self.expect(
                    "arm\nclose_ssh\n" + ("$undo confirm lockdown\narm\n" if from_closed else "") + self.hold_in_container() +
                    "pass_time 1000\nkill() { [ \"$1\" = -0 ]; }\nexport -f kill\nwithin 25 ask\nshow_armed\n$undo status\nunset -f kill\nkill -0 $other && echo other goes on",
                    "held", "Restored.", "in time, code 0", '"armed":false', '"blocked_by":null', "other goes on", missing=["cannot be"],
                )

    def test_holder_that_nobody_can_see(self):
        self.expect(
            "sed -i 's/^find_holders() {/&\\n  return 0/' /usr/local/sbin/fleet-rollback\narm\nclose_ssh\n" + self.hold_in_container() +
            "pass_time 1000\n$undo status\nwithin 25 ask\nshow_ssh undone\nshow_armed\nkill -0 $other && echo other goes on",
            "held", '"blocked_by":"a program that cannot be seen and has the lock', "in time, code 0", "undone: 22 5822", '"armed":false', "other goes on",
        )

    def test_slow_look_at_other_processes_delays_nothing(self):
        # Every user can make it slow, with many processes and open files.
        self.expect(
            "arm\nclose_ssh\n" + self.hold_in_container() + "pass_time 1000\ncat > /usr/local/sbin/xargs <<'X'\n#!/bin/bash\n"
            "grep -c fleet-undo /run/fake/iptables/iptables-filter-INPUT | sed 's/^/openings at the search: /' >> /run/searches\nsleep 1000\nX\n"
            "chmod 755 /usr/local/sbin/xargs\nwithin 5 $undo status\nrm /run/searches\nwithin 25 ask\nhead -n 1 /run/searches\nshow_ssh undone\nshow_armed",
            "held", "cannot be seen", "in time, code 0", "Restored.", "in time, code 0", "openings at the search: 1", "undone: 22 5822", '"armed":false',
        )

    def test_status_names_a_holder_only_after_the_time(self):
        self.expect(
            "arm\n" + self.hold_in_container() + "$undo status\npass_time 1000\n$undo status",
            '"blocked_by":null', '"blocked_by":"a program that has the lock of fleet-rollback (process ', "in a container or another namespace)",
        )

    def test_many_that_take_the_lock_again_and_again(self):
        self.expect(
            "arm\nclose_ssh\nfor number in $(seq 25); do (while :; do flock /run/fleet-rollback.lock sleep 0.3; done) & done\nsleep 1\npass_time 1000\n"
            "within 40 ask\nshow_ssh undone\nshow_armed",
            "Restored.", "in time, code 0", "undone: 22 5822", '"armed":false',
        )

    def test_late_confirmation_changes_nothing(self):
        # It stands still at one place after the other, nobody can end it, and it goes on when the undo has done everything.
        for place in ("confirm() {", '  sync_disk || fail "the disk is slow or does not answer, so nothing is confirmed', "  get_past_iptables_lock\n  require_lock", "forget_armed_state() {"):
            with self.subTest(place=place):
                line = place.split("\n")[0]
                self.expect(
                    "cp /usr/local/sbin/fleet-rollback /usr/local/sbin/slow\n"
                    "python3 - <<'X'\n"
                    f"path, place = '/usr/local/sbin/slow', {place!r}\ntext = open(path).read()\nassert text.count(place) == 1\n"
                    "stop = 'touch /run/standing; while [ ! -e /run/go ]; do sleep 0.1; done\\n'\n"
                    "text = text.replace(place, place + '\\n' + stop if place.endswith('{') else stop + place)\nopen(path, 'w').write(text)\nX\n"
                    "arm\nclose_ssh\nslow confirm lockdown &\nlate=$!\nuntil [ -e /run/standing ]; do sleep 0.1; done\npass_time 1000\n"
                    "kill() { [ \"$1\" = -0 ]; }\nexport -f kill\nask\nunset -f kill\ntouch /run/go\nwait $late\necho late $?\nshow_ssh after\nshow_armed\n"
                    "ls /etc/ansible/facts.d\ncat /run/fake/iptables/*\necho end",
                    "Restored.", "late 3", "after: 22 5822", '"armed":false', "end", missing=["Confirmed", "fleet_lockdown", "fleet-undo"],
                )

    def test_confirmation_that_is_not_through_when_the_undo_takes_over_is_undone(self):
        # Its first sync ends while the undo waits, so it turns the timer off, and its second one is slow.
        slow_sync = (
            "cat > /usr/local/sbin/sync <<'X'\n#!/bin/bash\n"
            "if [ -e /run/slow ] && [ \"$1\" = -f ] && ps -o args= -p $PPID | grep -q timeout; then\n"
            "  if [ ! -L /etc/systemd/system/timers.target.wants/fleet-rollback.timer ]; then rm /run/slow; sleep 14\n"
            "  elif [ ! -e /run/first ]; then touch /run/first; sleep 3; fi\nfi\nexec /usr/bin/sync \"$@\"\nX\n"
        )
        for ends, code in ((True, 143), (False, 3)):
            with self.subTest(ends=ends):
                self.expect(
                    f"{slow_sync}arm\nclose_ssh\ntouch /run/slow\n$undo confirm lockdown &\nlate=$!\nuntil [ -e /run/first ]; do sleep 0.1; done\npass_time 1000\n"
                    + ("" if ends else "kill() { [ \"$1\" = -0 ]; }\nexport -f kill\n")
                    + "ask\nunset -f kill\nwait $late\necho late $?\nshow_ssh after\nshow_armed\nls /etc/ansible/facts.d\necho end",
                    "Restored.", f"late {code}", "after: 22 5822", '"armed":false', "end", missing=["Confirmed", "fleet_lockdown"],
                )

    # The opening beside the holder takes a while, and the holder gets through meanwhile.
    SLOW_OPENING = (
        "for name in iptables ip6tables; do mv /usr/local/sbin/$name /usr/local/sbin/$name-real\n"
        "printf '#!/bin/bash\\n[[ $* != *-I* ]] || sleep 2\\nexec /usr/local/sbin/%s-real \"$@\"\\n' $name > /usr/local/sbin/$name\nchmod 755 /usr/local/sbin/$name; done\n"
        "sed -i 's|${0##\\*/}|$(basename \"$0\" -real)|g' /usr/local/sbin/*-real\n"
    )

    def test_run_that_gets_through_while_the_undo_waits_counts(self):
        slow_sync = "cat > /usr/local/sbin/sync <<'X'\n#!/bin/bash\n[ ! -e /run/slow ] || {{ {}; }}\nexec /usr/bin/sync \"$@\"\nX\ntouch /run/slow\n"
        confirm = slow_sync.format(
            "if [ -L /etc/systemd/system/timers.target.wants/fleet-rollback.timer ]; then touch /run/first; sleep 2; else rm /run/slow; sleep 1000; fi"
        ) + "sed -i 's/^readonly SYNC_SECONDS=.*/readonly SYNC_SECONDS=5/' /usr/local/sbin/fleet-rollback\n"
        extend = slow_sync.format("touch /run/first; rm /run/slow; sleep 8")
        for prepare, command, clock, said, after in (
            (confirm, "confirm", "", "Confirmed.", '"armed":false'),
            (extend, "extend 30", "sed -i 's/^write_deadline() {/&\\n  touch \\/run\\/first; sleep 1/' /usr/local/sbin/fleet-rollback\n", "within 30 minutes", '"armed":true'),
        ):
            with self.subTest(command=command):
                self.expect(
                    f"arm\nclose_ssh\n{self.SLOW_OPENING}{prepare}{clock}pass_time {885 if clock else 0}\n$undo {command} &\nearlier=$!\n"
                    f"until [ -e /run/first ]; do sleep 0.05; done\n{'' if clock else 'pass_time 1000'}\nask\nwait $earlier\necho earlier $?\nshow_ssh after\nshow_armed",
                    said, "earlier 0", "after: none", after, missing=["Restored."],
                )

    def test_confirmation_that_fails_does_not_bring_the_undo_forward(self):
        self.expect(
            "arm\nclose_ssh\nhurry\ntouch /run/fake/hung-disk\n$undo confirm\necho confirm $?\nrm /run/fake/hung-disk\nask\nshow_ssh after\nshow_armed",
            "nothing is confirmed", "confirm 1", "after: none", '"armed":true', missing=["Restored."],
        )

    def test_extension_that_is_ended_halfway_does_not_put_the_undo_off(self):
        self.expect(
            "sed 's/^  # The deadline is on disk already/touch \\/run\\/standing; sleep 60\\n&/' /usr/local/sbin/fleet-rollback > /usr/local/sbin/slow\nchmod 755 /usr/local/sbin/slow\n"
            "sed -i 's/^take_lock_for_undo() {/&\\n  touch \\/run\\/asked; until [ -e \\/run\\/standing ]; do sleep 0.1; done/' /usr/local/sbin/fleet-rollback\n"
            "sed -i 's/^arm() {/&\\n  until [ -e \\/run\\/asked ]; do sleep 0.1; done/' /usr/local/sbin/slow\n"
            "arm\nclose_ssh\nslow extend 30 &\nextend=$!\nsleep 1\npass_time 1000\nask\nwait $extend\necho extend $?\nshow_ssh after\nshow_armed",
            "Restored.", "extend 143", "after: 22 5822", '"armed":false', missing=["within 30 minutes"],
        )

    def test_refused_run_changes_nothing_for_the_undo(self):
        self.expect(
            "arm\nclose_ssh\n$undo arm 5 firewall\nask\nshow_ssh early\nshow_armed\n"
            "sed -i 's/^write_deadline() {/&\\n  touch \\/run\\/first; sleep 2/' /usr/local/sbin/fleet-rollback\npass_time 885\n$undo extend 30 &\nextend=$!\n"
            "until [ -e /run/first ]; do sleep 0.05; done\n$undo arm 5 firewall &\nsleep 0.3\nask\nwait $extend\necho extend $?\nshow_ssh after\nshow_armed",
            "early: none", '"armed":true', "within 30 minutes", "extend 0", "after: none", '"armed":true', missing=["Restored."],
        )

    def test_confirmation_that_stands_still_at_its_last_step_is_undone_or_through(self):
        # Before or after its mark, and longer than the undo waits for it: what it says and what the undo does have to match.
        for place in ('  chmod "$MODE_FINISHED"', "  # Again, because an undo"):
            with self.subTest(place=place):
                self.expect(
                    "cp /usr/local/sbin/fleet-rollback /usr/local/sbin/slow\npython3 - <<'X'\n"
                    f"path, place = '/usr/local/sbin/slow', {place!r}\ntext = open(path).read()\nassert text.count(place) == 1\n"
                    "text = text.replace(place, 'touch /run/standing; while [ ! -e /run/go ]; do sleep 0.1; done\\n' + place)\nopen(path, 'w').write(text)\nX\n"
                    # The timer has asked already when the confirmation turns it off.
                    "sed -i 's/^take_lock_for_undo() {/&\\n  touch \\/run\\/asked; until [ -e \\/run\\/standing ]; do sleep 0.1; done/' /usr/local/sbin/fleet-rollback\n"
                    "sed -i 's/^  sync_disk || fail \"the disk is slow or does not answer, so nothing is conf/until [ -e \\/run\\/asked ]; do sleep 0.1; done\\n&/' /usr/local/sbin/slow\n"
                    "arm\nclose_ssh\nslow confirm lockdown &\nlate=$!\nsleep 1\npass_time 1000\nkill() { [ \"$1\" = -0 ]; }\nexport -f kill\nask\nunset -f kill\n"
                    "touch /run/go\nwait $late\necho late $?\nshow_ssh after\nshow_armed\nls /etc/ansible/facts.d\necho end",
                    "Restored.", "late 3", "after: 22 5822", '"armed":false', "end", missing=["Confirmed", "fleet_lockdown"],
                )

    def test_undo_that_is_replaced_does_not_say_that_there_is_no_state(self):
        self.expect(
            "sed 's/^restore() {/&\\ntouch \\/run\\/standing; while [ ! -e \\/run\\/go ]; do sleep 0.1; done/' /usr/local/sbin/fleet-rollback > /usr/local/sbin/slow\nchmod 755 /usr/local/sbin/slow\n"
            "arm\nclose_ssh\nslow run &\nlate=$!\nuntil [ -e /run/standing ]; do sleep 0.1; done\npass_time 1000\nkill() { [ \"$1\" = -0 ]; }\nexport -f kill\nask\nunset -f kill\n"
            "touch /run/go\nwait $late\necho late $?\nshow_ssh after\nshow_armed",
            "Restored.", "late 1", "after: 22 5822", '"armed":false',
        )

    def test_nothing_needs_room_in_memory(self):
        # Only the folders of the fakes keep some.
        full = (
            "mkdir /etc/fake\ncp -a /run/fake/. /etc/fake\nmount -t tmpfs -o size=1m fleet-test /run\nmkdir -p /run/fake /run/systemd/system\nmount --bind /etc/fake /run/fake\n"
            "for name in uptime:/proc/uptime boot:/proc/sys/kernel/random/boot_id; do mount --bind /run/fake/${name%%:*} ${name#*:}; done\n"
        )
        fill = ": > /run/fleet-rollback.lock\ncat /dev/zero > /run/filler 2>/dev/null\n[ \"$(df --output=avail /run | tail -n 1)\" -eq 0 ] && echo full\n"
        for before, command in (("", "ask"), ("$undo confirm lockdown\n", "fleet-restore-ssh"), ("$undo confirm lockdown\narm\n", "ask"), ("", "$undo run")):
            with self.subTest(before=before, command=command):
                self.expect(
                    f"{full}arm\nclose_ssh\n{before}pass_time 1000\n{fill}within 20 {command}\nshow_armed", "full", "Restored.", "in time, code 0", '"armed":false',
                )
        self.expect(f"{full}arm\nclose_ssh\n{fill}within 20 $undo confirm lockdown\nshow_armed", "full", "Confirmed", "in time, code 0", '"armed":false')

    def test_late_confirmation_does_not_cancel_an_undo_that_is_tried_again(self):
        self.expect(
            "sed 's/^confirm() {/&\\ntouch \\/run\\/standing; while [ ! -e \\/run\\/go ]; do sleep 0.1; done/' /usr/local/sbin/fleet-rollback > /usr/local/sbin/slow\nchmod 755 /usr/local/sbin/slow\n"
            "arm\nclose_ssh\nslow confirm lockdown &\nlate=$!\nuntil [ -e /run/standing ]; do sleep 0.1; done\npass_time 1000\ntouch /run/fake/broken-ufw\n"
            "kill() { [ \"$1\" = -0 ]; }\nexport -f kill\nask\nunset -f kill\ntouch /run/go\nwait $late\necho late $?\nshow_ssh between\nshow_armed\nrm /run/fake/broken-ufw\nfire\nshow_ssh after\nshow_armed",
            "late 3", "between: 22 5822", '"armed":true', "Restored.", "after: 22 5822", '"armed":false',
        )

    def test_two_undos_replace_the_lock_one_after_the_other(self):
        self.expect(
            "arm\nclose_ssh\n" + self.hold_in_container() + "pass_time 1000\nkill() { [ \"$1\" = -0 ]; }\nexport -f kill\n$undo due & one=$!\n$undo run & two=$!\nwait $one $two\nunset -f kill\n"
            "show_ssh undone\nshow_armed\nls /run | grep -c 'lock.new' || true",
            "Restored.", "undone: 22 5822", '"armed":false', "0",
        )

    def test_lock_file_that_cannot_be_used_does_not_stop_the_undo(self):
        self.expect(
            "arm\nclose_ssh\nrm /run/fleet-rollback.lock\nmkdir -p /run/fleet-rollback.lock/x\n$undo confirm lockdown\npass_time 1000\nwithin 25 ask\nshow_ssh undone\nshow_armed",
            "cannot use /run/fleet-rollback.lock", "Going on without a lock", "in time, code 0", "undone: 22 5822", '"armed":false', missing=["Confirmed"],
        )

    def test_confirmation_does_not_wait_without_end(self):
        self.expect(
            "hurry\narm\nclose_ssh\nstick extend 5\nwithin 5 $undo confirm lockdown\nwithin 5 $undo arm 5\nshow_armed\npass_time 1000\nask\nshow_ssh undone",
            "fleet-rollback extend (process ", "is still running, so this has done nothing", "in time, code 1", "in time, code 1", '"armed":true',
            "undone: 22 5822", missing=["Confirmed"],
        )

    def test_restoring_ssh_gets_past_a_stuck_run(self):
        self.expect(
            "arm\nclose_ssh\n$undo confirm lockdown\nstick arm 5\nwithin 30 fleet-restore-ssh\nshow_ssh after\nshow_stuck",
            "Public SSH is open again", "in time, code 0", "after: 22 5822", "stuck: ended",
        )

    def test_dead_mount_does_not_matter(self):
        self.expect(
            "touch /run/fake/dead-mount\nwithin 20 arm\nclose_ssh\nwithin 20 $undo extend 5\nwithin 20 $undo confirm lockdown\n"
            "within 20 fleet-restore-ssh\nshow_ssh after",
            "in time, code 0", "in time, code 0", "in time, code 0", "Public SSH is open again", "in time, code 0", "after: 22 5822",
        )

    def test_disk_that_does_not_answer_confirms_nothing(self):
        self.expect(
            "hurry\narm\nclose_ssh\ntouch /run/fake/hung-disk\nwithin 20 $undo confirm\nshow_armed\nfire\nshow_ssh meanwhile\nshow_armed\n"
            "rm /run/fake/hung-disk\nfire\nshow_ssh undone\nshow_armed",
            "nothing is confirmed", "in time, code 1", '"armed":true', "meanwhile: 22 5822", '"armed":true', "undone: 22 5822", '"armed":false',
        )

    def test_nothing_is_armed_without_a_disk_that_answers(self):
        self.expect("hurry\ntouch /run/fake/hung-disk\nwithin 20 $undo arm 5\nshow_armed", "Change nothing", "in time, code 1", '"armed":false')

    def test_ufw_that_hangs_leaves_ssh_open(self):
        self.expect(
            "hurry\narm\nclose_ssh\ntouch /run/fake/hung-ufw\npass_time 1000\nwithin 30 ask\nshow_ssh meanwhile\nshow_armed\nrm /run/fake/hung-ufw\n"
            "fire\nshow_ssh undone\nshow_armed",
            "in time, code 1", "meanwhile: 22 5822", '"armed":true', "undone: 22 5822", '"armed":false',
        )

    def test_lock_of_iptables_that_is_never_given_back_is_passed_by(self):
        self.expect(
            "arm\nclose_ssh\ntouch /run/fake/locked-iptables\nfire\necho code $?\nshow_ssh undone\nshow_armed",
            "Changing the rules without it", "code 0", "undone: 22 5822", '"armed":false',
        )

    # --- Who armed it

    def test_role_confirms_only_what_it_has_armed(self):
        self.expect(
            "$undo arm 5 proxmox_firewall\nclose_ssh\n$undo arm 5 proxmox_ssh\necho other $?\n$undo confirm proxmox_ssh\necho other $?\n"
            "$undo status\nfire\nshow_ssh undone\n$undo arm 5 proxmox_ssh && $undo confirm proxmox_ssh\necho own $?\nshow_armed",
            "an earlier change by the role proxmox_firewall is not confirmed", "other 1", "so nothing is confirmed", "other 1",
            '"armed":true,"armed_by":"proxmox_firewall"', "undone: 22 5822", "own 0", '"armed":false',
        )

    def test_role_goes_on_with_its_own_change(self):
        self.expect(
            "$undo arm 5 firewall\nclose_ssh\npass_time 200\n$undo arm 5 firewall\necho code $?\n$undo extend 5\n$undo confirm firewall\necho code $?\nshow_ssh after",
            "Already armed", "code 0", "Confirmed", "code 0", "after: none",
        )

    def test_role_does_not_take_over_what_a_person_has_armed(self):
        self.expect(
            "$undo arm 5\nclose_ssh\n$undo arm 5 firewall\necho role $?\n$undo confirm\necho person $?",
            "an earlier change by somebody else", "role 1", "person 0",
        )

    # --- A Proxmox node

    def test_proxmox_node_is_put_back(self):
        self.expect(
            "become_proxmox > /dev/null 2>&1\nshow_files > /run/before\n$undo arm 5\nclose_proxmox\nshow_ssh closed\npass_time 270\nask\n"
            "show_ssh waiting\npass_time 15\nask\necho code $?\nshow_ssh undone\nshow_files | cmp - /run/before && echo same\n"
            "systemctl is-active pve-firewall.service\nshow_armed",
            "closed: none", "waiting: none", "code 0", "undone: 22 5822", "same", "active", '"armed":false',
        )

    def test_proxmox_node_is_open_while_its_disk_is_full(self):
        # Proxmox keeps its settings in a database on the disk, so they cannot be put back before there is space.
        self.expect(
            "become_proxmox > /dev/null 2>&1\nshow_files > /run/before\n$undo arm 5\nclose_proxmox\nfill_disk\nfire\necho code $?\nshow_ssh full\n"
            "show_armed\nshow_last_run\nempty_disk\npass_time 15\nask\necho code $?\nshow_ssh undone\n"
            "show_files | cmp - /run/before && echo same\nshow_armed",
            "code 1", "full: 22 5822", '"armed":true', '"incomplete"', "code 0", "undone: 22 5822", "same", '"armed":false',
        )

    def test_proxmox_node_with_a_damaged_state_is_only_opened(self):
        self.expect(
            "become_proxmox > /dev/null 2>&1\n$undo arm 5\nclose_proxmox\necho x >> /var/lib/fleet/rollback/saved/files/etc/pve/firewall/cluster.fw\n"
            "fire\necho code $?\nshow_ssh opened\ncat /etc/pve/local/host.fw\nshow_last_run",
            "code 4", "opened: 22 5822", "host", '"damaged"',
        )


if __name__ == "__main__":
    unittest.main()
