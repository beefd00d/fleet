"""Tests for what install.sh says about options that a setup which runs already does not take."""

import pathlib
import subprocess
import tempfile
import unittest

INSTALLER = pathlib.Path(__file__).parents[3] / "install.sh"
SCRIPT = INSTALLER.read_text(encoding="utf-8")
FUNCTIONS = SCRIPT[SCRIPT.index("saved_answer() {"):SCRIPT.index("# The ports of a machine")]
NOT_GIVEN = {
    "allow_downgrade": "false", "build": "false", "pulse": "false", "logs": "false", "auth_key": "", "playbook_given": "false", "playbook": "central", "owner_login": "",
    "name": "", "location": "", "admin_user": "", "domain": "", "domain_given": "false", "timezone": "", "roles": "", "admin_key_file": "",
}
ANSWERS = """fleet_name: "atlas"
fleet_location: "nyc"
fleet_admin_user: "alex"
fleet_base_domain: "example.dev"
fleet_timezone: "America/New_York"
fleet_roles: [app, db]
fleet_owner_login: "alex@example.dev"
"""


class Reconnect(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.answers = pathlib.Path(folder.name) / "bootstrap.yml"
        self.answers.write_text(ANSWERS)

    def warnings(self, running="central", **given):
        settings = "\n".join(f"{name}='{value}'" for name, value in {**NOT_GIVEN, **given}.items())
        result = subprocess.run(
            ["bash", "-c", f"""set -euo pipefail
            warn() {{ echo "$*"; }}
            ANSWERS_FILE={self.answers}
            read_remote() {{ bash -c "$1" | tail -n 1; }}
            remote_root() {{ bash -c "$1"; }}
            {settings}
            {FUNCTIONS}
            warn_about_unused_options {running}"""], capture_output=True, text=True, check=False)
        self.assertEqual((result.stderr, result.returncode), ("", 0))
        return result.stdout.splitlines()

    def test_is_silent_without_options_or_with_the_saved_answers(self):
        self.assertEqual(self.warnings(), [])
        self.assertEqual(self.warnings(
            name="atlas", location="nyc", admin_user="alex", domain="example.dev", domain_given="true", timezone="America/New_York",
            roles="app,db", owner_login="alex@example.dev", playbook_given="true"), [])

    def test_names_every_option_that_the_next_run_takes(self):
        lines = self.warnings(
            allow_downgrade="true", build="true", pulse="true", auth_key="key", playbook_given="true", playbook="machine", owner_login="sam@example.dev")
        self.assertEqual(len(lines), 1)
        self.assertIn(": --allow-downgrade --build --pulse --tailscale-auth-key --machine-only --owner-login. Run the same command again", lines[0])

    def test_names_every_answer_that_differs(self):
        lines = self.warnings(
            name="copper", location="lax", admin_user="sam", domain="example.com", domain_given="true", timezone="UTC", roles="proxy",
            admin_key_file="key.pub")
        self.assertEqual(len(lines), 1)
        self.assertIn(": --name --location --admin-user --domain --timezone --roles --admin-key-file. When it has ended", lines[0])

    def test_names_an_emptied_domain(self):
        self.assertIn(": --domain.", self.warnings(domain_given="true")[0])


if __name__ == "__main__":
    unittest.main()
