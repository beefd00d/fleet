"""Runs the tasks that keep Fleet's secret key, and the template of settings.env, on made-up files.

Needs ansible-playbook with the collections, and user namespaces or sudo without a password, because the files belong to root.
"""

import base64
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import unittest

ROLE = pathlib.Path(__file__).parents[1]
BOOTSTRAP = ROLE.parents[1]
KEY, OTHER_KEY = "a1" * 32, "b2" * 32
LINE = f"FLEET_SECRET_KEY='{KEY}'\n"
# What 0.1.4 leaves: every line but the one of the key.
OLDER_SETTINGS = "FLEET_OWNER_LOGINS='owner@example.dev'\n"
AS_ROOT = (["unshare", "--user", "--map-root-user"], ["sudo", "-n", "--preserve-env"])
VARIABLES = {
    "fleet_app_owner_logins": "owner@example.dev", "fleet_app_machine_resolver": "", "fleet_app_release_list_address": "",
    "fleet_timezone": "UTC", "fleet_admin_user": "alex", "fleet_base_domain": "example.dev", "fleet_name": "atlas",
    "fleet_location": "nyc", "fleet_admin_ssh_keys": [], "fleet_tailscale_client_id": "", "fleet_tailscale_client_secret": "",
    "getent_group": {"fleet-audit": ["x", "999"]},
}


def find_root():
    for command in AS_ROOT:
        if subprocess.run([*command, "true"], capture_output=True, check=False).returncode == 0:
            return command
    raise RuntimeError("These tests need user namespaces, or sudo without a password")


class SecretKey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = find_root()

    def setUp(self):
        self.folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(subprocess.run, [*self.root, "rm", "--recursive", self.folder], check=True)
        (self.folder / "opt").mkdir()
        (self.folder / "etc/private").mkdir(parents=True)
        self.settings, self.second = self.folder / "opt/settings.env", self.folder / "etc/private/secret-key.env"
        copy = self.folder / "roles/fleet_app"
        for part in ("tasks", "templates", "vars"):
            shutil.copytree(ROLE / part, copy / part)
        # Only these two parts of the role. The others need Docker, Tailscale and a group.
        write_settings = {"name": "Write", "no_log": True, "ansible.builtin.template": {
            "src": "settings.env.j2", "dest": str(self.settings), "mode": "0600", "owner": "root", "group": "root"}}
        tasks = [{"name": "Key", "ansible.builtin.import_tasks": "secret_key.yml"}, write_settings]
        (copy / "tasks/test.yml").write_text(json.dumps(tasks), encoding="utf-8")
        play = [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": [
            {"ansible.builtin.include_role": {"name": "fleet_app", "tasks_from": "test"}}]}]
        (self.folder / "playbook.yml").write_text(json.dumps(play), encoding="utf-8")

    def run_role(self, *options):
        """The most detailed output, so that a value which it shows anywhere is found."""
        paths = {"fleet_app_folder": str(self.folder / "opt"), "fleet_app_secret_key_files": [str(self.settings), str(self.second)]}
        environment = {**os.environ, "ANSIBLE_ROLES_PATH": str(self.folder / "roles"), "ANSIBLE_HOME": str(self.folder / "home"),
                       "ANSIBLE_LOCAL_TEMP": str(self.folder / "temporary"), "ANSIBLE_NOCOLOR": "1",
                       # With sudo, files of root would stay in the folders of Ansible.
                       "PYTHONDONTWRITEBYTECODE": "1",
                       # Otherwise in the home of root, where the root of a user namespace may not write.
                       "ANSIBLE_REMOTE_TEMP": str(self.folder / "temporary-of-root"),
                       "ANSIBLE_CONFIG": str(BOOTSTRAP / "ansible.cfg")}
        before = self.read(self.settings), self.read(self.second)
        result = subprocess.run(
            [*self.root, "env", f"PATH={os.environ['PATH']}", "ansible-playbook", "-vvv", "--diff", *options, "--inventory", "localhost,",
             "--extra-vars", json.dumps({**VARIABLES, **paths}), self.folder / "playbook.yml"],
            capture_output=True, text=True, env=environment, check=False)
        self.output = result.stdout + result.stderr
        for value in (KEY, OTHER_KEY, *self.read_keys()):
            self.assertNotIn(value[:16], self.output)
        for content in filter(None, (*before, self.read(self.settings), self.read(self.second))):
            self.assertNotIn(base64.b64encode(content.encode()).decode(), self.output)
        return result.returncode

    def read(self, file):
        return subprocess.run([*self.root, "cat", file], capture_output=True, text=True, check=False).stdout

    def read_owner_and_mode(self, path):
        """As root, because with sudo the files really belong to root, and the user of the test cannot look into their folder."""
        return subprocess.run([*self.root, "stat", "--format", "%u %a", path], capture_output=True, text=True, check=True).stdout.strip()

    def read_keys(self):
        return [key for file in (self.settings, self.second) for key in re.findall(r"^FLEET_SECRET_KEY='(.+)'$", self.read(file), re.MULTILINE)]

    def expect_kept(self, key):
        self.assertEqual(self.run_role(), 0, self.output)
        self.assertEqual(self.read_keys(), [key, key])
        self.assertEqual(self.read_owner_and_mode(self.settings), "0 600")
        self.assertEqual(self.read_owner_and_mode(self.second), "0 600")
        self.assertEqual(self.read_owner_and_mode(self.second.parent), "0 700")
        self.assertEqual(self.run_role(), 0, self.output)
        self.assertIn("changed=0", self.output)
        self.assertEqual(self.read_keys(), [key, key])

    def expect_stopped(self, message):
        before = self.read(self.settings), self.read(self.second)
        self.assertNotEqual(self.run_role(), 0)
        self.assertIn(message, self.output)
        self.assertEqual((self.read(self.settings), self.read(self.second)), before)

    def expect_damaged(self):
        """The damaged line can have the right key, so the message must not begin with deleting."""
        self.expect_stopped("is damaged in")
        self.assertLess(self.output.index("Delete nothing yet"), self.output.index(f"delete {self.second}"))

    def test_only_the_settings_have_it(self):
        self.settings.write_text(OLDER_SETTINGS + LINE)
        self.expect_kept(KEY)

    def test_an_older_setup_has_removed_it_from_the_settings(self):
        self.settings.write_text(OLDER_SETTINGS)
        self.second.write_text(LINE)
        self.expect_kept(KEY)

    def test_the_settings_are_gone(self):
        self.second.write_text(LINE)
        self.expect_kept(KEY)

    def test_neither_has_it(self):
        self.second.parent.rmdir()
        self.settings.write_text(OLDER_SETTINGS + "FLEET_SECRET_KEY=''\n")
        self.assertEqual(self.run_role(), 0, self.output)
        first, second = self.read_keys()
        self.assertRegex(first, "^[0-9a-f]{64}$")
        self.assertEqual(first, second)
        self.expect_kept(first)

    def test_both_differ(self):
        self.settings.write_text(LINE)
        self.second.write_text(LINE.replace(KEY, OTHER_KEY))
        self.expect_stopped("is not the same in")

    def test_a_line_that_was_put_back_without_quotes(self):
        self.settings.write_text(OLDER_SETTINGS + LINE.replace("'", ""))
        self.expect_kept(KEY)

    def test_a_damaged_key_is_never_replaced(self):
        short = LINE.replace(KEY, KEY[:-1])
        cases = [(short, LINE), (short, None), ("", short), (short, short), (LINE, short), (LINE, "damaged"), ("", KEY), ("", ""),
                 ("", "FLEET_SECRET_KEY=''\n"), (LINE + short, None), (f"FLEET_SECRET_KEY=\n'{KEY}'\n", None)]
        for settings, second in cases:
            with self.subTest(settings=settings, second=second):
                self.settings.write_text(settings)
                self.second.unlink(missing_ok=True)
                if second is not None:
                    self.second.write_text(second)
                self.expect_damaged()

    def test_a_line_that_only_compose_can_read_is_never_replaced(self):
        for line in (" " + LINE, "export " + LINE, LINE.replace("=", " = "), LINE.replace("=", ": "), "\ufeff" + LINE):
            for second in (None, LINE.replace(KEY, OTHER_KEY)):
                with self.subTest(line=line, second=second):
                    self.settings.write_text(OLDER_SETTINGS + line)
                    self.second.unlink(missing_ok=True)
                    if second:
                        self.second.write_text(second)
                    self.expect_damaged()

    def test_a_preview_writes_nothing(self):
        self.second.parent.rmdir()
        self.assertEqual(self.run_role("--check"), 0, self.output)
        for path in (self.settings, self.second.parent):
            self.assertEqual(subprocess.run([*self.root, "test", "-e", path], check=False).returncode, 1)


class Order(unittest.TestCase):
    def test_the_key_is_kept_before_the_settings_are_written(self):
        tasks = (ROLE / "tasks/main.yml").read_text(encoding="utf-8")
        self.assertLess(tasks.index("import_tasks: secret_key.yml"), tasks.index("import_tasks: settings.yml"))
        self.assertNotIn("fleet_app_secret_key", (ROLE / "tasks/settings.yml").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
