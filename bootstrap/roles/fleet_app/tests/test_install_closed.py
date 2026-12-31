"""Tests for what install.sh says about public SSH on a machine that is marked as closed. Only that function, with an audit that answers as told."""

import json
import pathlib
import subprocess
import tempfile
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
FUNCTION = SCRIPT[SCRIPT.index("say_whether_ssh_is_closed() {"):SCRIPT.index("say_what_is_next() {")]


class Closed(unittest.TestCase):
    def say(self, answer, greeting=":"):
        with tempfile.TemporaryDirectory() as folder:
            audit = pathlib.Path(folder) / "fleet-audit"
            audit.write_text(f"#!/bin/sh\ncat <<'X'\n{answer}\nX\n", encoding="utf-8")
            audit.chmod(0o755)
            script = f"""set -euo pipefail
                PATH={folder}:$PATH name=app01.nyc connection_arguments=
                say() {{ printf '%s\\n' "$*"; }}
                remote_root() {{ {greeting}; bash -c "$1"; }}
                {FUNCTION}
                say_whether_ssh_is_closed"""
            return subprocess.run(["bash", "-c", script, "install.sh"], capture_output=True, text=True, check=True).stdout

    def answer(self, *openings, status="known"):
        return json.dumps({"sections": {"firewall": {"ssh_openings": {"status": status, "value": list(openings)}}}})

    def test_names_the_rules_that_let_ssh_in(self):
        opening = {"family": "ipv4", "rule": "-A INPUT -p tcp -m comment --comment \"left over\" -j ACCEPT", "source": None, "ports": [5822]}
        for greeting in (":", "echo Welcome"):
            with self.subTest(greeting=greeting):
                output = self.say(self.answer(opening), greeting)
                self.assertIn("marked as closed, but the firewall lets it in", output)
                self.assertIn('  ipv4: -A INPUT -p tcp -m comment --comment "left over" -j ACCEPT', output)
                self.assertIn("install.sh --lockdown app01.nyc", output)
                self.assertNotIn("Welcome", output)

    def test_says_what_it_did_not_check(self):
        home = {"family": "ipv4", "rule": "-A ufw-user-input -s 192.168.1.0/24 -j ACCEPT", "source": "192.168.1.0/24", "ports": [22]}
        for openings in ((), (home,)):
            with self.subTest(openings=openings):
                output = self.say(self.answer(*openings))
                self.assertIn("no rule of the firewall lets it in from the internet. This run did not try it from outside", output)

    def test_claims_nothing_without_an_answer(self):
        for answer in ("", "not json", self.answer(status="unknown")):
            with self.subTest(answer=answer):
                self.assertEqual(self.say(answer), "Public SSH is marked as closed. This run could not check it.\n")


if __name__ == "__main__":
    unittest.main()
