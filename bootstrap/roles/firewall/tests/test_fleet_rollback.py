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
NAMESPACES = (["unshare", "--user", "--map-root-user", "--mount"], ["sudo", "-n", "unshare", "--mount"])


def find_namespace():
    for command in NAMESPACES:
        if subprocess.run([*command, "mount", "-t", "tmpfs", "test", "/mnt"], capture_output=True, check=False).returncode == 0:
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
            ("rm /var/lib/fleet/rollback/deadline", 0), ("echo nonsense > /var/lib/fleet/rollback/deadline", 0),
        ):
            with self.subTest(change):
                opened = "after: 22 5822" if left == 0 else "after: none"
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
                    '"result":"incomplete" "saved_state":"damaged"', "Port 5822", "new", "tailnet only", "22/tcp", "5822/tcp",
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
        output = self.run_machine("arm\nstat -c '%n %a %u' /run/fleet-rollback.lock\necho \"in the folder for all: [$(ls /run/lock)]\"")
        self.assertIn("/run/fleet-rollback.lock 600 0\n", output)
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
