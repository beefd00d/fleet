"""Tests for what install.sh says when Fleet's address has no certificate. Only those functions, with a machine that answers as told."""

import pathlib
import subprocess
import tempfile
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
FUNCTIONS = SCRIPT[SCRIPT.index("# read_certificate_limit "):SCRIPT.index("# --- Lockdown")]
HOST = "atlas.example.ts.net"
ADDRESS = f"https://{HOST}:8443"
REFUSED = f'cert("{HOST}"): getCertPEM: 429 urn:ietf:params:acme:error:rateLimited: '
RETRY = "in the last 168h0m0s, retry after 2030-01-02 03:04:05 UTC: see https://letsencrypt.org/docs/rate-limits/"
OF_THE_TAILNET = f'{REFUSED}too many certificates (50) already issued for "example.ts.net" {RETRY}'
OF_THE_NAME = f"{REFUSED}too many certificates (5) already issued for this exact set of identifiers {RETRY}"


class Certificate(unittest.TestCase):
    def check(self, log, opens=False, runs=True):
        """Returns the exit code and the output of the check and of what the installer says at its end."""
        with tempfile.TemporaryDirectory() as folder:
            programs = {
                "sudo": 'shift; exec "$@"',
                "tailscale": f"echo '{ADDRESS} (tailnet only)'; echo 'https://{HOST}:8444 (tailnet only)'",
                "curl": f'case "$*" in *{HOST}*) exit {0 if opens else 35} ;; *) exit {0 if runs else 7} ;; esac',
                "journalctl": f"cat <<'X'\n{log}\nX",
                "sleep": "",
            }
            for name, body in programs.items():
                program = pathlib.Path(folder) / name
                program.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
                program.chmod(0o755)
            script = f"""set -euo pipefail
                PATH={folder}:$PATH name=app01.nyc connection_arguments= playbook=central login_user=root admin_user=alex
                fleet_port=8443 panel_port=8444 pulse_port=8445
                WEB_APP_SECONDS=60 RECONNECT_PAUSE_SECONDS=5 WEB_APP_ADDRESS=http://127.0.0.1:8700/healthz
                say() {{ printf '%s\\n' "$*"; }}
                warn() {{ say "Warning: $*"; }}
                die() {{ say "Error: $*"; exit 1; }}
                remote() {{ bash -c "$1"; }}
                read_remote() {{ bash -c "$1" < /dev/null | tail -n 1; }}
                is_marked_locked_down() {{ return 1; }}
                {FUNCTIONS}
                check_web_app
                say_what_is_next"""
            result = subprocess.run(["bash", "-c", script, "install.sh"], capture_output=True, text=True, check=False)
            self.assertEqual(result.stderr, "")
            return result.returncode, result.stdout

    def test_the_limit_of_the_tailnet_is_not_that_of_the_name(self):
        code, output = self.check(OF_THE_TAILNET)
        self.assertEqual(code, 0, output)
        self.assertIn("at most 50 certificates in 7 days for all new names in a tailnet", output)
        self.assertIn("Another name for the machine does not help", output)
        self.assertNotIn("give the machine another name", output)
        self.assertIn("Wait until 2030-01-02 03:04 UTC, then open the address. Let's Encrypt gave this time. It can move if more", output)

    def test_the_limit_of_the_name_offers_another_name(self):
        for log in (OF_THE_NAME, OF_THE_NAME.replace("identifiers", "domains"), f"{OF_THE_TAILNET}\n{OF_THE_NAME}"):
            with self.subTest(log=log):
                code, output = self.check(log)
                self.assertEqual(code, 0, output)
                self.assertIn("at most 5 certificates in 7 days for the same name", output)
                self.assertIn("give the machine another name", output)

    def test_another_limit_and_one_without_a_time(self):
        code, output = self.check(f"{REFUSED}too many new orders (300) from this account")
        self.assertEqual(code, 0, output)
        self.assertNotIn("at most 5", output)
        self.assertIn("sudo journalctl -u tailscaled", output)
        self.assertIn("which can take up to 7 days", output)
        self.assertNotIn("gave this time", output)

    def test_still_says_what_is_next(self):
        _, output = self.check(OF_THE_TAILNET)
        self.assertIn(f"Fleet:         {ADDRESS}", output)
        self.assertIn("These addresses do not open until 2030-01-02 03:04 UTC", output)
        self.assertIn("install.sh --lockdown app01.nyc", output)

    def test_any_other_reason_stops(self):
        # The refusal for another name, such as that of a Service, says nothing about this one. Nor does one before the certificate came.
        for log in ("", f'{OF_THE_NAME}\ncert("{HOST}"): got cert', OF_THE_TAILNET.replace(HOST, "pulse.example.ts.net")):
            with self.subTest(log=log):
                code, output = self.check(log)
                self.assertEqual(code, 1)
                self.assertIn(f"{ADDRESS} does not answer", output)
        code, output = self.check(OF_THE_TAILNET, runs=False)
        self.assertEqual(code, 1)
        self.assertIn("the web app does not run", output)

    def test_an_address_that_opens(self):
        code, output = self.check(OF_THE_TAILNET, opens=True)
        self.assertEqual(code, 0)
        self.assertIn(f"The web app answers at {ADDRESS}", output)
        self.assertNotIn("do not open", output)


if __name__ == "__main__":
    unittest.main()
