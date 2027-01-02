"""Tests for how long install.sh waits for a machine, which failed logins it tries again, and how a lockdown ends
that nobody can confirm.

Only the functions for that run, with an ssh that fails as told, on a clock of its own.
"""

import pathlib
import re
import subprocess
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
LIMITS = "\n".join(re.findall(r"^readonly (?:SSH_LOST|\w+_SECONDS|RESTART_MINUTES)=\d+$", SCRIPT, re.MULTILINE))
LOGIN = SCRIPT[SCRIPT.index("# has_passed "):SCRIPT.index("# try_ports ")]
CONNECT = SCRIPT[SCRIPT.index("connect() {"):SCRIPT.index("# -T, because with a forced terminal")]
LOCKDOWN = SCRIPT[SCRIPT.index("# --- Lockdown"):SCRIPT.index("# prove_tailnet_login ")].replace("undo_minutes=$DEFAULT", "true $DEFAULT")
PROVE = SCRIPT[SCRIPT.index("prove_key_login() {"):SCRIPT.index("follow_run() {")]

SILENT = "ssh: connect to host 192.0.2.1 port 22: Connection timed out"
DROPPED = "kex_exchange_identification: read: Connection reset by peer\nConnection reset by 192.0.2.1 port 22"
TOLD_WHY = "debug1: kex_exchange_identification: banner line 0: Exceeded MaxStartups\n" \
    "kex_exchange_identification: Connection closed by remote host\nConnection closed by 192.0.2.1 port 22"
REFUSED = "root@192.0.2.1: Permission denied (publickey)."
REFUSED_AFTER_GREETING = f"debug1: kex_exchange_identification: banner line 0: Welcome\n{REFUSED}"
# What a client is told about an account that has expired
REFUSED_LATE = "debug1: SSH2_MSG_SERVICE_ACCEPT received\nConnection closed by 192.0.2.1 port 22"
FINGERPRINT = "SHA256:abc"


class Machine(unittest.TestCase):
    def run_installer(self, command, answers, seconds_for_a_login=1):
        """Runs a command of the installer. ssh gives the answers one after another and then keeps to the last. None is a login
        that works. Returns the exit code, the output, how often ssh ran, and the seconds that passed."""
        cases = "\n".join(
            f"{number if number < len(answers) else '*'}) {login} ;;" for number, login in enumerate((
                f"echo 'debug1: Server accepts key: key {FINGERPRINT} agent' >&2; return 0" if answer is None
                else f"echo '{answer}' >&2; return 255" for answer in answers), start=1))
        script = f"""set -euo pipefail
            {LIMITS}
            work_dir=$(mktemp -d) SECONDS=0 logins=0
            trap 'rm -r "$work_dir"' EXIT
            touch "$work_dir/error"
            ssh_options=(-F /dev/null) control_socket=$work_dir/ssh host_key_name=192.0.2.1 known_hosts_file=/dev/null
            target_host=192.0.2.1 initial_port=22 login_user=root refused_user=root lockdown=false undo_minutes=5
            DEFAULT_FLEET_SSH_PORT=5822 admin_user=alex admin_keys=key
            connection_user=root connection_host=192.0.2.1 connection_port=22
            ssh() {{
              logins=$((logins + 1)) SECONDS=$((SECONDS + {seconds_for_a_login}))
              case "$logins" in {cases} esac
            }}
            ssh-keygen() {{ echo '256 {FINGERPRINT} key'; }}
            sleep() {{ SECONDS=$((SECONDS + $1)); }}
            say() {{ echo "$*"; }}
            end() {{ echo "$logins $SECONDS"; exit "$1"; }}
            die() {{ echo "Error: $*"; end 1; }}
            close_connection() {{ :; }}
            remote() {{ cat > /dev/null; }}
            connect_once() {{ try_login root 192.0.2.1 22 any; }}
            try_ports() {{ try_login alex "$1" 5822 key; }}
            try_admin() {{ try_ports 192.0.2.1; }}
            {LOGIN}
            {CONNECT}
            {PROVE}
            {command}
            end 0"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        *output, last = result.stdout.splitlines()
        logins, seconds = map(int, last.split())
        return result.returncode, "\n".join(output), logins, seconds


class Wait(Machine):
    def test_connect_counts_the_time_of_the_logins_too(self):
        code, output, _, seconds = self.run_installer("connect", [SILENT], seconds_for_a_login=30)
        self.assertEqual(code, 1)
        self.assertIn("Trying for 3 minutes", output)
        self.assertGreaterEqual(seconds, 180)
        # The last login may begin just before the time is over.
        self.assertLess(seconds, 180 + 30 + 5)

    def test_reconnect_counts_the_time_of_the_logins_too(self):
        code, output, _, seconds = self.run_installer("reconnect", [SILENT], seconds_for_a_login=15)
        self.assertEqual(code, 1)
        self.assertIn("did not come back within 15 minutes", output)
        self.assertGreaterEqual(seconds, 900)
        # Each try is two logins, as root and as the admin user.
        self.assertLess(seconds, 900 + 2 * 15 + 5)


class DroppedLogin(Machine):
    def test_is_tried_again(self):
        for command in ("connect", "reconnect", "try_login alex 192.0.2.1 5822 key", "prove_key_login"):
            for answer in (DROPPED, TOLD_WHY):
                with self.subTest(command=command, answer=answer):
                    code, output, logins, _ = self.run_installer(command, [answer, answer, None])
                    self.assertEqual((code, logins), (0, 3), output)
                    self.assertEqual(output.count("ended before a login"), 1)

    def test_is_given_up_after_a_minute(self):
        for command in ("try_login alex 192.0.2.1 5822 key || end 1", "prove_key_login"):
            with self.subTest(command=command):
                code, output, _, seconds = self.run_installer(command, [DROPPED], seconds_for_a_login=4)
                self.assertEqual(code, 1)
                self.assertGreaterEqual(seconds, 60)
                self.assertLess(seconds, 60 + 4 + 5)
                self.assertNotIn("none of the chosen SSH keys", output)

    def test_a_refusal_after_it_is_final(self):
        for command in ("connect", "prove_key_login"):
            with self.subTest(command=command):
                code, _, logins, _ = self.run_installer(command, [DROPPED, REFUSED, None])
                self.assertEqual((code, logins), (1, 2))


class RefusedLogin(Machine):
    def test_is_never_repeated(self):
        for command, answer in (("connect", REFUSED), ("prove_key_login", REFUSED), ("prove_key_login", REFUSED_LATE),
                                ("connect", REFUSED_AFTER_GREETING), ("prove_key_login", REFUSED_AFTER_GREETING)):
            with self.subTest(command=command, answer=answer):
                code, output, logins, _ = self.run_installer(command, [answer, None])
                self.assertEqual((code, logins), (1, 1))
                self.assertNotIn("ended before a login", output)
        _, output, _, _ = self.run_installer("prove_key_login", [REFUSED])
        self.assertIn("none of the chosen SSH keys can log in", output)


class UnconfirmedLockdown(Machine):
    """The machine is silent on the tailnet. On the public address it answers from the minute `opens` on."""

    def lock_down(self, opens, undo="idle", last='{"result":"restored"}', public_login=0):
        return self.run_installer(f"""lockdown=true DEFAULT_UNDO_MINUTES=5 LONGEST_UNDO_MINUTES=15 fleet_ssh_port=5822
            LOCKDOWN_FACT=/nowhere connection_user=alex tailnet_address=100.64.0.9 last_undo=earlier run_started=true
            {LOCKDOWN}
            is_port_open() {{ [ "$SECONDS" -ge {opens * 60} ]; }}
            read_undo_state() {{ echo {undo}; }}
            read_last_undo() {{ echo '{last}'; }}
            try_admin() {{ try_ports 100.64.0.9; }}
            try_login() {{
              logins=$((logins + 1)) SECONDS=$((SECONDS + 15))
              [ "$2" = 100.64.0.9 ] || {{ echo "public login"; return {public_login}; }}
              return "$LOGIN_UNREACHABLE"
            }}
            explain_lockdown_wait
            reconnect""", [SILENT])

    def test_says_when_the_machine_undoes_it(self):
        _, output, _, _ = self.lock_down(opens=99)
        self.assertIn("the machine undoes it automatically, 5 minutes after it closed SSH or after its restart", output)
        self.assertRegex(output, r"usually before \d\d:\d\d\. From \d\d:\d\d on")

    def test_ends_soon_after_the_undo(self):
        for opens in (1, 7):
            with self.subTest(opens=opens):
                code, output, _, seconds = self.lock_down(opens)
                self.assertEqual(code, 1)
                self.assertIn("the machine undid the lockdown", output)
                self.assertIn("SSH and the firewall are as they were before", output)
                self.assertGreaterEqual(seconds, max(opens, 5) * 60)
                self.assertLess(seconds, max(opens, 5) * 60 + 60)

    def test_says_when_the_undo_could_not_open_ssh(self):
        _, output, _, _ = self.lock_down(6, last='{"result":"open","ssh":"open"}')
        self.assertIn("The undo ran, and SSH is open to the internet", output)

    def test_an_open_port_alone_proves_no_undo(self):
        for answers in ({"undo": "armed"}, {"undo": "unknown"}, {"last": "earlier"}, {"last": ""}):
            with self.subTest(answers=answers):
                code, output, _, seconds = self.lock_down(1, **answers)
                self.assertEqual(code, 1)
                self.assertNotIn("undid the lockdown", output)
                self.assertIn("lockdown is not confirmed", output)
                self.assertGreaterEqual(seconds, 600)

    def test_a_refused_public_login_is_not_repeated(self):
        _, output, _, _ = self.lock_down(1, public_login=1)
        self.assertEqual(output.count("public login"), 1)
        self.assertIn("lockdown is not confirmed", output)


if __name__ == "__main__":
    unittest.main()
