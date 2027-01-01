"""logs.sh of the installer: what it takes from Fleet, and what it writes on the machine."""
import os
import pathlib
import subprocess
import tempfile
import unittest

REMOTE = pathlib.Path(__file__).resolve().parents[3] / "remote"
TOKEN = "b" * 64
FIRST, SECOND = "http://100.64.0.21:9427", "http://100.127.0.22:9427"


class LogsOfTheCentralMachine(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        for name in ("etc", "bin", "remote"):
            (self.folder / name).mkdir()
        common = (REMOTE / "common.sh").read_text().replace("/etc/fleet", str(self.folder / "etc"))
        (self.folder / "remote" / "common.sh").write_text(common)
        script = (REMOTE / "logs.sh").read_text().replace("/etc/fleet", str(self.folder / "etc"))
        (self.folder / "remote" / "logs.sh").write_text(script)
        self.answers = self.folder / "etc" / "bootstrap.yml"
        self.answers.write_text('fleet_name: atlas\nfleet_log_servers: []\nfleet_log_write_token_file: ""\n')

    def run_step(self, step, *lines, shown=(), code=0):
        (self.folder / "bin" / "docker").write_text("#!/bin/sh\ncat <<'END'\n" + "\n".join(lines) + f"\nEND\nexit {code}\n")
        (self.folder / "bin" / "docker").chmod(0o755)
        environment = {**os.environ, "PATH": f"{self.folder / 'bin'}:{os.environ['PATH']}"}
        return subprocess.run(["bash", str(self.folder / "remote" / "logs.sh"), step, *shown], capture_output=True, text=True, env=environment)

    def test_asks_then_saves_and_shows_no_token(self):
        answer = (f"server {FIRST}", f"server {SECOND}", f"token {TOKEN}")
        asked = self.run_step("ask", *answer)
        self.assertEqual((asked.returncode, asked.stdout), (0, f"{FIRST}\n{SECOND}\n"))
        self.assertEqual([file.name for file in self.folder.rglob("*") if file.is_file() and TOKEN in file.read_text()], ["docker"])
        saved = self.run_step("save", *answer, shown=(FIRST, SECOND))
        self.assertEqual((saved.returncode, saved.stdout + saved.stderr), (0, ""))
        token_file = self.folder / "etc" / "log-write-token"
        self.assertEqual((token_file.read_text(), token_file.stat().st_mode & 0o777), (f"{TOKEN}\n", 0o600))
        self.assertEqual([line for line in self.answers.read_text().splitlines() if line], [
            "fleet_name: atlas", f'fleet_log_servers: ["{FIRST}","{SECOND}"]', f"fleet_log_write_token_file: {token_file}"])

    def test_saves_only_what_the_owner_saw(self):
        for shown in ((), (FIRST,), (SECOND, FIRST)):
            with self.subTest(shown=shown):
                saved = self.run_step("save", f"server {FIRST}", f"server {SECOND}", f"token {TOKEN}", shown=shown)
                self.assertIn("other log servers now", saved.stderr)
                self.assertIn("fleet_log_servers: []", self.answers.read_text())

    def test_takes_nothing_but_log_servers_on_the_tailnet(self):
        token = f"token {TOKEN}"
        for lines in (
            [token], [f"server {FIRST}"], [f"server {FIRST}", "token short"], [f"server {FIRST}"] * 3 + [token],
            ["server http://192.0.2.10:9427", token], ["server http://100.128.0.1:9427", token], [f"server {FIRST}/x", token],
            [f"server {FIRST}", 'server "]\nfleet_admin_user: eve', token], ["server http://100.64.0.1:22", token], [f"server {FIRST};id", token],
        ):
            with self.subTest(lines=lines):
                self.assertNotEqual(self.run_step("ask", *lines).returncode, 0)
                self.assertNotEqual(self.run_step("save", *lines, shown=(FIRST,)).returncode, 0)
                self.assertIn("fleet_log_servers: []", self.answers.read_text())

    def test_a_fleet_that_does_not_know_the_question_changes_nothing(self):
        self.assertNotEqual(self.run_step("ask", "", code=1).returncode, 0)
        self.assertNotEqual(self.run_step("save", "", shown=(FIRST,), code=1).returncode, 0)

    def test_a_list_over_several_lines_is_left_alone(self):
        self.answers.write_text("fleet_log_servers:\n  - http://192.0.2.10:9427\n")
        self.assertIn("several lines", self.run_step("save", f"server {FIRST}", f"token {TOKEN}", shown=(FIRST,)).stderr)
        self.assertEqual(self.answers.read_text(), "fleet_log_servers:\n  - http://192.0.2.10:9427\n")


if __name__ == "__main__":
    unittest.main()
