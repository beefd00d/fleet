"""Runs the real tasks that decide whether the saved result must be renewed, on made-up files.

Needs ansible-playbook. Starts no service: the handler only says that it ran.
"""

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROLE = pathlib.Path(__file__).parents[1]
HANDLER = "Run the new fleet-audit once"
EARLIER, LATER = 1_000_000_000, 1_000_000_060


class Renew(unittest.TestCase):
    def setUp(self):
        self.folder = pathlib.Path(tempfile.mkdtemp())
        self.addCleanup(shutil.rmtree, self.folder)
        self.program, self.service = self.folder / "fleet-audit", self.folder / "fleet-audit.service"
        self.sender = self.folder / "vlagent.service"
        self.result = self.folder / "latest.json"
        copy = self.folder / "roles/audit"
        for part in ("tasks", "defaults", "vars"):
            shutil.copytree(ROLE / part, copy / part)
        (copy / "handlers").mkdir()
        handler = {"name": HANDLER, "ansible.builtin.debug": {"msg": "STARTED"}}
        (copy / "handlers/main.yml").write_text(json.dumps([handler]), encoding="utf-8")
        play = [{"hosts": "localhost", "connection": "local", "gather_facts": False, "tasks": [
            {"ansible.builtin.include_role": {"name": "audit", "tasks_from": "renew"}}]}]
        (self.folder / "playbook.yml").write_text(json.dumps(play), encoding="utf-8")

    def write(self, file, modified_at):
        file.write_text("{}", encoding="utf-8")
        os.utime(file, (modified_at, modified_at))

    def starts_audit(self, *options):
        variables = {"audit_folder": str(self.folder), "audit_result_sources": [str(self.program), str(self.service), str(self.sender)]}
        environment = {**os.environ, "ANSIBLE_ROLES_PATH": str(self.folder / "roles"), "ANSIBLE_HOME": str(self.folder / "home"),
                       "ANSIBLE_LOCAL_TEMP": str(self.folder / "temporary"), "ANSIBLE_NOCOLOR": "1",
                       "ANSIBLE_CONFIG": str(ROLE.parents[1] / "ansible.cfg")}
        run = subprocess.run(
            ["ansible-playbook", *options, "--inventory", "localhost,", "--extra-vars", json.dumps(variables), self.folder / "playbook.yml"],
            capture_output=True, text=True, env=environment, check=False)
        self.assertEqual(run.returncode, 0, run.stdout + run.stderr)
        started = "STARTED" in run.stdout
        self.assertEqual("changed=0 " not in run.stdout, started, run.stdout)
        return started

    def test_a_new_program_or_service_renews_it_once(self):
        for new, old in ((self.program, self.service), (self.service, self.program)):
            with self.subTest(new=new.name):
                self.write(old, EARLIER - 60)
                self.write(self.result, EARLIER)
                self.write(new, LATER)
                self.assertTrue(self.starts_audit())
                self.write(self.result, LATER + 1)
                self.assertFalse(self.starts_audit())

    def test_new_log_servers_renew_it_once(self):
        self.write(self.program, EARLIER - 60)
        self.write(self.service, EARLIER - 60)
        self.write(self.result, EARLIER)
        self.assertFalse(self.starts_audit())
        self.write(self.sender, LATER)
        self.assertTrue(self.starts_audit())
        self.write(self.result, LATER + 1)
        self.assertFalse(self.starts_audit())

    def test_a_machine_without_a_result(self):
        self.write(self.program, EARLIER)
        self.write(self.service, EARLIER)
        self.assertTrue(self.starts_audit())

    def test_a_preview_of_a_new_machine(self):
        self.assertFalse(self.starts_audit("--check"))


class Role(unittest.TestCase):
    def test_looks_at_the_unit_that_the_role_logs_writes_before(self):
        self.assertIn("/etc/systemd/system/vlagent.service\n", (ROLE / "vars/main.yml").read_text(encoding="utf-8"))
        play = (ROLE.parents[1] / "central.yml").read_text(encoding="utf-8")
        self.assertLess(play.index("role: logs,"), play.index("role: audit,"))

    def test_the_role_has_the_handler_that_is_asked_for(self):
        self.assertIn(f"notify: {HANDLER}\n", (ROLE / "tasks/renew.yml").read_text(encoding="utf-8"))
        self.assertIn(f"- name: {HANDLER}\n", (ROLE / "handlers/main.yml").read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
