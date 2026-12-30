"""Tests for the check in install.sh that stops before an older version replaces a newer one.

Only the functions of that check run, with the connection replaced by a shell on this machine.
"""

import json
import pathlib
import re
import subprocess
import tempfile
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
FUNCTIONS = SCRIPT[SCRIPT.index("# is_older "):SCRIPT.index("copy_bootstrap() {")]
VERSION_PATTERN = re.search(r"^readonly VERSION_PATTERN=.*$", SCRIPT, re.MULTILINE).group()


class Versions(unittest.TestCase):
    def test_compares_by_number(self):
        for first, second, is_older in (
            ("0.9.0", "0.10.0", True), ("0.10.0", "0.9.0", False), ("1.0.0", "1.0.0", False), ("1.2.3", "1.2.10", True),
            ("2.0.0", "1.9.9", False), ("1.9.9", "2.0.0", True), ("1.10.0", "1.9.5", False),
        ):
            result = subprocess.run(["bash", "-c", f"set -eu\n{FUNCTIONS}\nif is_older {first} {second}; then echo yes; fi"],
                                    capture_output=True, text=True, check=True)
            self.assertEqual(result.stdout == "yes\n", is_older, (first, second))


class Check(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)

    def install(self, setup=None, current=None, previous=None):
        (self.folder / "updater.json").write_text(json.dumps({"repository": "example/fleet", "setupVersion": setup}, indent=4))
        entries = {name: {"version": version, "name": version} if version else None
                   for name, version in (("current", current), ("previous", previous))}
        # As on a machine: the updater writes this file only after Fleet has worked once.
        if current:
            (self.folder / "state.json").write_text(json.dumps({**entries, "switching": None}, indent=2))

    def check(self, own_version, allow_downgrade="false", saved_version=""):
        """What install.sh says when it stops, or an empty text when it goes on."""
        script = f"""set -euo pipefail
            {VERSION_PATTERN}
            UPDATER_SETTINGS_FILE={self.folder}/updater.json UPDATER_STATE_FILE={self.folder}/state.json
            INSTALLED_FILE={self.folder}/installed.json
            repository=/ allow_downgrade={allow_downgrade}
            git() {{ echo {own_version}; }}
            read_remote() {{ bash -c "$1" | tail -n 1; }}
            saved_answer() {{ echo {saved_version}; }}
            matches() {{ [[ $1 =~ $2 ]]; }}
            die() {{ echo "$*"; exit 1; }}
            {FUNCTIONS}
            stop_before_downgrade"""
        result = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(result.stderr, "")
        self.assertEqual(result.returncode, 1 if result.stdout else 0)
        return result.stdout

    def test_a_first_installation(self):
        self.assertEqual(self.check("0.1.0"), "")

    def test_an_installation_that_was_cut_off_before_fleet_ran(self):
        self.install(setup="0.1.0")
        self.assertEqual(self.check("0.1.0"), "")
        (self.folder / "updater.json").write_text("")
        self.assertEqual(self.check("0.1.0"), "")

    def test_the_same_or_a_newer_version(self):
        self.install(setup="0.9.0", current="0.9.0", previous="0.8.0")
        for version in ("0.9.0", "0.10.0"):
            self.assertEqual(self.check(version), "")

    def test_older_than_what_the_button_installed(self):
        self.install(setup="0.9.0", current="0.10.0", previous="0.9.0")
        message = self.check("0.9.0")
        for part in ("Fleet 0.9.0", "Fleet 0.10.0", "--allow-downgrade", "Nothing was changed"):
            self.assertIn(part, message)
        self.assertEqual(self.check("0.9.0", allow_downgrade="true"), "")

    def test_older_than_the_program_after_going_back(self):
        self.install(setup="0.10.0", current="0.9.0")
        self.assertIn("Fleet 0.10.0", self.check("0.9.0"))

    def test_a_newer_release_named_in_the_settings(self):
        self.install(setup="0.9.0", current="0.10.0")
        self.assertEqual(self.check("0.9.0", saved_version="0.10.0"), "")
        self.install(setup="0.9.0", current="0.11.0")
        self.assertIn("Fleet 0.11.0", self.check("0.9.0", saved_version="0.10.0"))
        self.install(setup="0.10.0", current="0.10.0")
        self.assertIn("Fleet 0.10.0", self.check("0.9.0", saved_version="0.10.0"))

    def test_a_version_that_cannot_be_read(self):
        self.install(setup="0.9.0", current="unknown")
        self.assertIn("cannot tell", self.check("0.9.0"))

    def test_a_damaged_or_missing_file_is_not_a_machine_without_fleet(self):
        for name in ("updater.json", "state.json"):
            for content in ("", "\0" * 100, '{\n  "current": {\n    "na', None):
                with self.subTest(name=name, content=content):
                    self.install(setup="0.9.0", current="0.10.0")
                    (self.folder / "installed.json").write_text('{\n  "version": "0.10.0"\n}\n')
                    file = self.folder / name
                    file.unlink() if content is None else file.write_text(content)
                    # 0.10.0 is the newest, so nothing but the unreadable file can stop it.
                    self.assertIn("cannot tell", self.check("0.10.0"))


if __name__ == "__main__":
    unittest.main()
