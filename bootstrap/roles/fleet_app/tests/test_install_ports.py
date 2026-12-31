"""Tests for how install.sh learns and checks the ports of a machine, and for the options that count for one run only.

Only the functions for that run, with the connection replaced by a shell on this machine.
"""

import pathlib
import re
import subprocess
import tempfile
import unittest

BOOTSTRAP = pathlib.Path(__file__).parents[3]
SCRIPT = (BOOTSTRAP / "install.sh").read_text(encoding="utf-8")


def cut(start, end):
    return SCRIPT[SCRIPT.index(start):SCRIPT.index(end)]


CONSTANTS = "\n".join(re.findall(r"^readonly (?:DEFAULT_|USED_PORTS|PORT_PATTERN).*$", SCRIPT, re.MULTILINE))
FUNCTIONS = "\n".join((
    cut("matches() {", "quote() {"), cut("check_port() {", "readonly CHANGE_OPTION="), cut("is_fleet_ssh_port() {", "for known_port in"),
    cut("saved_answer() {", "# The ports of a machine"), cut("learn_ports() {", "# A machine keeps the kind"),
    cut("is_target_on_tailnet() {", "finish() {"),
))


class Installer(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.answers = pathlib.Path(folder.name) / "bootstrap.yml"
        self.answers.touch()

    def run_script(self, script, given_ssh_port="", connection_port="22"):
        result = subprocess.run(
            ["bash", "-c", f"""set -euo pipefail
            die() {{ echo "Error: $*"; exit 1; }}
            warn() {{ echo "Warning: $*"; }}
            {CONSTANTS}
            ANSWERS_FILE={self.answers} given_ssh_port={given_ssh_port} connection_port={connection_port} fleet_ssh_ports=""
            fleet_ssh_port=${{given_ssh_port:-$DEFAULT_FLEET_SSH_PORT}} fleet_port=$DEFAULT_FLEET_PORT panel_port=$DEFAULT_PANEL_PORT pulse_port=$DEFAULT_PULSE_PORT
            read_remote() {{ bash -c "$1" | tail -n 1; }}
            {FUNCTIONS}
            {script}"""], capture_output=True, text=True, check=False)
        self.assertEqual(result.stderr, "")
        return result.stdout.strip()

    def learn(self, answers, **known):
        self.answers.write_text(answers)
        return self.run_script('learn_ports; echo "$fleet_ssh_port/$fleet_port/$panel_port/$pulse_port/$fleet_ssh_ports"', **known)

    def test_defaults_are_those_of_the_roles(self):
        settings = (BOOTSTRAP / "group_vars" / "all.yml").read_text(encoding="utf-8")
        ports = [re.search(rf"^{name}: (\d+)", settings, re.MULTILINE).group(1)
                 for name in ("fleet_ssh_port", "fleet_app_serve_port", "fleet_dokploy_panel_serve_port", "fleet_pulse_serve_port")]
        self.assertEqual(self.learn('fleet_name: "atlas"\n'), "/".join([*ports, ports[0]]))

    def test_used_ports_are_those_of_the_roles(self):
        check = (BOOTSTRAP / "roles" / "base" / "tasks" / "check-ports.yml").read_text(encoding="utf-8")
        ports = re.search(r"base_used_ports: \[(.*)\]", check).group(1).replace(",", "")
        self.assertEqual(self.run_script('echo "$USED_PORTS"'), ports)

    def test_reads_the_settings_of_the_machine(self):
        answers = 'fleet_ssh_port: 5922 # mine\nfleet_app_serve_port: "9443"\nfleet_dokploy_panel_serve_port: 9444\nfleet_pulse_serve_port: 9445\n'
        self.assertEqual(self.learn(answers), "5922/9443/9444/9445/5922")

    def test_keeps_the_port_it_came_in_on_while_a_run_changes_it(self):
        self.assertEqual(self.learn("fleet_ssh_port: 5922\n", connection_port="5822"), "5922/8443/8444/8445/5922 5822")
        self.assertEqual(self.learn("fleet_ssh_port: 5922\n", connection_port="5922"), "5922/8443/8444/8445/5922")

    def test_says_that_the_option_does_not_change_a_machine_that_is_set_up(self):
        lines = self.learn("fleet_ssh_port: 5922\n", given_ssh_port="6022").splitlines()
        self.assertRegex(lines[0], "^Warning: --fleet-ssh-port is not used.*5922")
        self.assertEqual(lines[1], "5922/8443/8444/8445/5922")

    def test_refuses_a_port_that_cannot_work(self):
        for ports in (
            "fleet_ssh_port=22", "fleet_ssh_port=0", "fleet_ssh_port=65536", "fleet_ssh_port=05922", "fleet_ssh_port=ssh",
            "fleet_ssh_port=8443", "fleet_ssh_port=8700", "fleet_port=443", "panel_port=8443", "pulse_port=8444", "pulse_port=9191", "fleet_ssh_port=8445", "panel_port=99999999999999999999",
        ):
            message = self.run_script(f"{ports}; check_ports 'Change it'; echo accepted")
            self.assertRegex(message, "^Error: fleet_.* Nothing was changed. Change it$", ports)

    def test_accepts_other_ports(self):
        for ports in ("fleet_ssh_port=5922", "fleet_ssh_port=8443 fleet_port=9443", "fleet_port=8444 panel_port=8443", "fleet_ssh_port=65535"):
            self.assertEqual(self.run_script(f"{ports}; check_ports 'Change it'; echo accepted"), "accepted", ports)

    def test_knows_whether_the_address_is_on_the_tailnet(self):
        def on_tailnet(target, reached, tailscale="printf '100.64.0.7\\nfd7a:115c:a1e0::7\\n'", host=None):
            return self.run_script(f"""tailnet_address="" target_host={target} connection_host={host or target}
                export SSH_CONNECTION='192.0.2.1 50000 {reached} 5822'
                tailscale() {{ {tailscale}; }}; export -f tailscale
                remote() {{ bash -c "$1"; }}
                if is_target_on_tailnet; then echo yes; else echo no; fi""") == "yes"

        self.assertTrue(on_tailnet("100.64.0.7", "100.64.0.7"))
        self.assertTrue(on_tailnet("fd7a:115c:a1e0::7", "fd7a:115c:a1e0::7"))
        self.assertTrue(on_tailnet("atlas", "100.64.0.7"))
        self.assertFalse(on_tailnet("192.0.2.10", "192.0.2.10"))
        self.assertFalse(on_tailnet("atlas.example.dev", "192.0.2.10"))
        # The public address did not answer, so the connection goes to the tailnet one.
        self.assertFalse(on_tailnet("192.0.2.10", "100.64.0.7", host="100.64.0.7"))
        self.assertFalse(on_tailnet("192.0.2.10", "192.0.2.10", tailscale="return 127"))


    def attempts(self, answers, known_admin="", admin="", ports="5822", initial_port="22"):
        """The logins that connect_once tries. answers: which <user>@<port> are open or refuse, everything else is silent."""
        cases = " ".join(f"{login}) return {code} ;;" for login, code in answers.items())
        return self.run_script(f"""readonly LOGIN_WORKED=0 LOGIN_REFUSED=1 LOGIN_UNREACHABLE=2
            readonly USER_PATTERN='^[a-z]+$' TAILNET_PATTERN='^100'
            fleet_ssh_ports='{ports}' fleet_ssh_port={ports.split()[0]} initial_port={initial_port} lockdown=false
            target_host=192.0.2.10 login_user=root admin_user='{admin}' known_admin='{known_admin}' known_admin_refused=false
            id() {{ echo tester; }}
            remembered() {{ :; }}
            try_login() {{ attempted_port=$3; printf '%s ' "$1@$3"; case "$1@$3" in {cases} *) return 2 ;; esac; }}
            {cut("try_ports() {", "known_admin=$(remembered")}
            {cut("connect_once() {", "connect() {")}
            connect_once || true""").split()

    def test_tries_the_new_and_the_old_port_before_root(self):
        self.assertEqual(self.attempts({"alex@5822": 0}, known_admin="alex", ports="5922 5822"), ["alex@5922", "alex@5822"])

    def test_never_tries_root_after_a_refusal_on_fleets_port(self):
        for ports in ("5922", "5922 5822"):
            port = ports.split()[-1]
            self.assertEqual(self.attempts({f"alex@{port}": 1}, known_admin="alex", ports=ports)[-1], f"alex@{port}")
        self.assertEqual(self.attempts({"alex@5922": 1}, admin="alex", ports="5922"), ["alex@5922"])

    def test_a_new_machine_gets_root_last(self):
        self.assertEqual(self.attempts({"root@22": 0}, ports="5922"), ["tester@5922", "root@22"])


class OptionsForOneRun(unittest.TestCase):
    """start.sh, with its paths in a temporary folder and the commands that change the system replaced."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)
        self.host_variables = self.folder / "state" / "inventory" / "host_vars" / "localhost"
        (self.folder / "start.sh").write_text((BOOTSTRAP / "remote" / "start.sh").read_text(encoding="utf-8"))
        paths = (BOOTSTRAP / "remote" / "common.sh").read_text(encoding="utf-8")
        for path, name in (("/etc/fleet/bootstrap.yml", "answers.yml"), ("/var/lib/fleet/bootstrap", "state"), ("/var/log/fleet", "log")):
            self.assertIn(path, paths)
            paths = paths.replace(path, str(self.folder / name))
        (self.folder / "common.sh").write_text(paths)

    def start(self, build, allow_downgrade, secrets=""):
        subprocess.run(["bash", "-c", f"""install() {{ :; }}; systemctl() {{ :; }}; sync() {{ :; }}; export -f install systemctl sync
            bash {self.folder}/start.sh central {build} {allow_downgrade} example/fleet"""], input=secrets, text=True, check=True)
        return [path.name for path in sorted(self.host_variables.iterdir())]

    def test_an_option_wins_over_the_saved_settings_and_is_gone_afterwards(self):
        # Ansible reads the files in this order, and the last value wins.
        self.assertEqual(self.start("true", "true"), ["answers.yml", "build.yml", "downgrade.yml"])
        self.assertEqual((self.host_variables / "build.yml").read_text(), "fleet_build: true\n")
        self.assertEqual((self.host_variables / "downgrade.yml").read_text(), "fleet_allow_downgrade: true\n")
        self.assertEqual(self.start("false", "false"), ["answers.yml"])

    def test_passes_on_each_secret_that_was_given(self):
        for given, expected in (
            ("tskey-1\n\n", 'fleet_tailscale_auth_key: "tskey-1"\n'),
            ("\nkey-2\n", 'fleet_dokploy_api_key: "key-2"\n'),
            ("tskey-1\nkey-2\n", 'fleet_tailscale_auth_key: "tskey-1"\nfleet_dokploy_api_key: "key-2"\n'),
        ):
            self.start("false", "false", given)
            self.assertEqual((self.host_variables / "auth-key.yml").read_text(), expected)


if __name__ == "__main__":
    unittest.main()
