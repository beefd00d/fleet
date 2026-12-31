"""Tests for the check in preflight.sh that refuses a machine that is in use. Only that function runs, with other programs."""

import pathlib
import subprocess
import tempfile
import unittest

SCRIPT = (pathlib.Path(__file__).parents[3] / "remote" / "preflight.sh").read_text(encoding="utf-8")
FUNCTION = SCRIPT[SCRIPT.index("check_unused() {"):SCRIPT.index("suggest_name() {")]
SSH_LISTENER = 'LISTEN 0 4096 0.0.0.0:22 0.0.0.0:* users:(("systemd",pid=1,fd=60))'
TAILSCALE_LISTENER = 'LISTEN 0 4096 100.64.0.7%tailscale0:58257 0.0.0.0:* users:(("tailscaled",pid=9,fd=27))'
WEB_LISTENER = 'LISTEN 0 4096 0.0.0.0:80 0.0.0.0:* users:(("nginx",pid=9,fd=6))'
# As OpenSSH answers while its service is stopped.
STOPPED_SERVER = """if [ "$1" = -T ]; then echo 'Missing privilege separation directory: /run/sshd' >&2; exit 255; fi
echo 'port 22'; echo 'port 5822'"""


class Unused(unittest.TestCase):
    def check(self, listeners, ssh_server=STOPPED_SERVER):
        """What the check says is wrong. It fails when the script ends without having looked at everything."""
        with tempfile.TemporaryDirectory() as folder:
            for name, commands in (("sshd", ssh_server), ("docker", ""), ("podman", "")):
                program = pathlib.Path(folder) / name
                program.write_text(f"#!/bin/sh\n{commands}\n", encoding="utf-8")
                program.chmod(0o755)
            script = f"""set -euo pipefail
                PATH={folder}:$PATH
                ss() {{ cat; }}
                problem() {{ echo "$*"; }}
                {FUNCTION}
                check_unused
                echo end"""
            result = subprocess.run(["bash", "-c", script], input="\n".join(listeners), capture_output=True, text=True,
                                    check=True)
        self.assertTrue(result.stdout.endswith("end\n"))
        return result.stdout.removesuffix("end\n")

    def test_accepts_a_stopped_ssh_server(self):
        self.assertEqual(self.check([TAILSCALE_LISTENER]), "")

    def test_knows_the_port_that_systemd_holds_for_the_ssh_server(self):
        self.assertEqual(self.check([SSH_LISTENER]), "")

    def test_refuses_another_program(self):
        self.assertIn("something already listens on port 80", self.check([SSH_LISTENER, WEB_LISTENER]))

    def test_goes_on_without_an_ssh_server(self):
        self.assertEqual(self.check([TAILSCALE_LISTENER], "exit 127"), "")


if __name__ == "__main__":
    unittest.main()
