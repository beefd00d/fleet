"""Tests for package-guard, which dpkg runs in place of ufw on a machine whose public SSH is closed."""

import base64
import json
import pathlib
import subprocess
import tempfile
import unittest

GUARD = pathlib.Path(__file__).parents[1] / "files" / "package-guard"
UPDATE = ["app", "update", "all"]


class PackageGuard(unittest.TestCase):
    def run_guard(self, *arguments, answer="closed", is_locked=True, has_audit=True):
        """What the command gave, whether the real ufw ran with the same arguments, and what the audit was asked."""
        with tempfile.TemporaryDirectory() as name:
            folder = pathlib.Path(name)
            (folder / "fact").write_text(json.dumps({"locked_down": is_locked}))
            (folder / "ufw").write_text(f'#!/bin/sh\nprintf "%s\\n" "$@" > {folder}/ran\nexit 7\n')
            (folder / "ufw").chmod(0o755)
            if has_audit:
                (folder / "audit").write_text(f"import json, sys\njson.dump(sys.argv[1:], open('{folder}/asked', 'w'))\nprint({answer!r})\n")
            text = GUARD.read_text()
            for path, own in (("/usr/sbin/ufw", "ufw"), ("/etc/ansible/facts.d/fleet_lockdown.fact", "fact"), ("/usr/local/sbin/fleet-audit", "audit")):
                self.assertEqual(text.count(path), 1)
                text = text.replace(path, f"{folder}/{own}")
            (folder / "guard").write_text(text)
            result = subprocess.run(["/bin/sh", folder / "guard", *arguments], capture_output=True, text=True, check=False)
            ran, asked = folder / "ran", folder / "asked"
            return result, ran.exists() and ran.read_text().splitlines() == list(arguments), json.loads(asked.read_text()) if asked.exists() else None

    def test_runs_ufw_when_its_files_open_nothing(self):
        result, has_run, asked = self.run_guard(*UPDATE)
        self.assertEqual((result.returncode, has_run), (7, True))
        self.assertEqual(asked[:2], ["--ssh-after-load", "--ufw-commands"])
        self.assertEqual(json.loads(base64.b64decode(asked[2])), [UPDATE])

    def test_leaves_the_command_out_when_ssh_would_open_or_nobody_knows(self):
        for answer, expected in (("open -A x -j ACCEPT (in /etc/ufw/user.rules, line 3)", "-A x -j ACCEPT (in /etc/ufw/user.rules, line 3)"), ("unknown why", "why"), ("", "")):
            with self.subTest(answer):
                result, has_run, _ = self.run_guard(*UPDATE, answer=answer)
                # An error could keep the package from being installed.
                self.assertEqual((result.returncode, has_run), (0, False))
                self.assertIn('Fleet has left out "ufw app update all"', result.stderr)
                self.assertIn(expected, result.stderr)
        self.assertFalse(self.run_guard(*UPDATE, has_audit=False)[1])

    def test_leaves_every_other_machine_and_question_alone(self):
        result, has_run, asked = self.run_guard(*UPDATE, answer="open x", is_locked=False)
        self.assertEqual((result.returncode, has_run, asked), (7, True, None))
        for question in (["status", "verbose"], ["version"], ["app", "list"]):
            self.assertEqual(self.run_guard(*question, answer="open x")[1:], (True, None))
        # A package can also ask for a rule.
        self.assertFalse(self.run_guard("allow", "80/tcp", answer="open x")[1])


if __name__ == "__main__":
    unittest.main()
