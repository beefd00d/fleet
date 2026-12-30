"""Test for how long install.sh waits for a machine that does not answer.

Only that function runs, with a login that takes as long as a silent address does, on a clock of its own.
"""

import pathlib
import subprocess
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
CONNECT = SCRIPT[SCRIPT.index("connect() {"):SCRIPT.index("# After a restart or a dropped connection.")]


class Wait(unittest.TestCase):
    def test_counts_the_time_of_the_logins_too(self):
        script = f"""set -euo pipefail
            LOGIN_WORKED=0 LOGIN_REFUSED=1 LOGIN_UNREACHABLE=2 FIRST_ANSWER_SECONDS=180 RECONNECT_PAUSE_SECONDS=5
            work_dir=$(mktemp -d) target_host=192.0.2.1 initial_port=22 SECONDS=0
            trap 'rm -r "$work_dir"' EXIT
            touch "$work_dir/error"
            connect_once() {{ SECONDS=$((SECONDS + 30)); return "$LOGIN_UNREACHABLE"; }}
            sleep() {{ SECONDS=$((SECONDS + $1)); }}
            say() {{ echo "$*"; }}
            die() {{ echo "$SECONDS"; exit 1; }}
            {CONNECT}
            connect"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual((result.returncode, result.stderr), (1, ""))
        message, waited = result.stdout.splitlines()
        self.assertIn("Trying for 3 minutes", message)
        self.assertGreaterEqual(int(waited), 180)
        # The last login may begin just before the time is over.
        self.assertLess(int(waited), 180 + 30 + 5)


if __name__ == "__main__":
    unittest.main()
