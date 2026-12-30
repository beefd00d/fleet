"""Tests for --owner-login of install.sh on a machine that has its answers already.

Only the functions for that run, with the connection replaced by a shell on this machine.
"""

import pathlib
import re
import subprocess
import tempfile
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
FUNCTIONS = SCRIPT[SCRIPT.index("saved_answer() {"):SCRIPT.index("# The ports of a machine")]
CHANGE_ANSWER = re.search(r"^readonly CHANGE_ANSWER=.*$", SCRIPT, re.MULTILINE).group()
OWNER = "alex@example.dev"


class OwnerLogin(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.answers = pathlib.Path(folder.name) / "bootstrap.yml"

    def run_script(self, script, owner_login=OWNER):
        result = subprocess.run(
            ["bash", "-c", f"""set -euo pipefail
            say() {{ echo "$*"; }}
            die() {{ echo "Error: $*"; exit 1; }}
            ANSWERS_FILE={self.answers} owner_login={owner_login} playbook=central
            {CHANGE_ANSWER}
            read_remote() {{ bash -c "$1" | tail -n 1; }}
            remote_root() {{ bash -c "$1"; }}
            {FUNCTIONS}
            {script}"""], capture_output=True, text=True, check=False)
        self.assertEqual(result.stderr, "")
        return result.stdout.strip()

    def test_replaces_an_empty_or_missing_answer(self):
        for answers in ('fleet_name: "atlas"\nfleet_owner_login: ""\nfleet_ssh_port: 5822\n', "fleet_owner_login:", 'fleet_name: "atlas"'):
            with self.subTest(answers):
                self.answers.write_text(answers)
                self.assertIn(f"Saved {OWNER} as fleet_owner_login", self.run_script("use_owner_login"))
                self.assertEqual(self.run_script("saved_answer fleet_owner_login"), OWNER)
                if "atlas" in answers:
                    self.assertEqual(self.run_script("saved_answer fleet_name"), "atlas")
                self.assertEqual(self.answers.read_text().count("fleet_owner_login"), 1)
                self.assertEqual(self.answers.stat().st_mode & 0o777, 0o600)

    def test_stops_and_names_both_when_another_one_is_saved(self):
        answers = "fleet_owner_login: 'other@example.dev'  # the owner\n"
        self.answers.write_text(answers)
        message = self.run_script("use_owner_login; echo went on")
        for part in ("Error", OWNER, "other@example.dev", "Nothing was changed"):
            self.assertIn(part, message)
        self.assertNotIn("went on", message)
        self.assertEqual(self.answers.read_text(), answers)

    def test_changes_nothing_when_it_is_the_same_or_not_given(self):
        answers = f'fleet_owner_login: "{OWNER}"\n'
        self.answers.write_text(answers)
        self.assertEqual(self.run_script("use_owner_login"), "")
        self.assertEqual(self.run_script("use_owner_login", owner_login='""'), "")
        self.assertEqual(self.answers.read_text(), answers)

    def test_is_refused_on_a_machine_without_fleet(self):
        self.answers.write_text("")
        self.assertIn("a machine without Fleet", self.run_script("playbook=machine; use_owner_login"))
        self.assertEqual(self.answers.read_text(), "")

    def test_a_new_machine_has_no_answers_and_no_error(self):
        self.assertEqual(self.run_script("saved_answer fleet_version"), "")


if __name__ == "__main__":
    unittest.main()
