"""Tests for what fleet-firewall-rules refuses and which commands it gives to UFW. They change no firewall."""

import base64
import contextlib
import hashlib
import importlib.machinery
import importlib.util
import io
import json
import pathlib
import shutil
import sys
import tempfile
import types
import unittest
from unittest import mock

PROGRAM = pathlib.Path(__file__).parents[1] / "files" / "fleet-firewall-rules"
sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("fleet_firewall_rules", str(PROGRAM))
rules = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_firewall_rules", loader))
loader.exec_module(rules)

FLEET_COMMENT = "fleet".encode().hex()
HOSTILE_COMMENT = "x'; touch /tmp/owned; $(id) {{ 7*7 }}"
FILE = f"""
### tuple ### allow any any 0.0.0.0/0 any 0.0.0.0/0 in_tailscale0 comment={FLEET_COMMENT}
### tuple ### allow tcp 443 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}
### tuple ### allow_log tcp 9000:9010 0.0.0.0/0 any 198.51.100.0/24 in comment={HOSTILE_COMMENT.encode().hex()}
### tuple ### allow any any 0.0.0.0/0 any 0.0.0.0/0 Nginx%20Full - in
"""
EXISTING = rules.parse_rules(FILE, "ipv4")
TAILNET, WEB, LOGGED, NGINX = EXISTING


def request(add=(), remove=(), **changes):
    machine = {"ssh_ports": [22, 5822], "is_locked": True, "home_network": "", "openings": [], **changes}
    return {"add": list(add), "remove": list(remove), **machine}


def rule(action="allow", protocol="tcp", port=None, source=None):
    return {"action": action, "protocol": protocol, "port": port, "source": source}


class Plan(unittest.TestCase):
    def plan(self, *arguments, **changes):
        return rules.plan(request(*arguments, **changes), EXISTING, has_ipv6=True)

    def assert_refused(self, text, *arguments, **changes):
        with self.assertRaises(rules.Refusal) as caught:
            self.plan(*arguments, **changes)
        self.assertIn(text, str(caught.exception))

    def test_adds_one_rule_for_each_family(self):
        _, added = self.plan([rule(port="8080")])
        self.assertEqual([entry["family"] for entry in added], ["ipv4", "ipv6"])
        _, added = self.plan([rule(port="8080", source="203.0.113.0/24")])
        self.assertEqual([entry["family"] for entry in added], ["ipv4"])

    def test_adds_nothing_that_is_there(self):
        _, added = self.plan([rule(port="8080")])
        self.assertEqual(rules.plan(request([rule(port="8080")]), [*EXISTING, *added], has_ipv6=True), ([], []))

    def test_never_opens_ssh_on_a_locked_machine(self):
        for wanted in (
            rule(port="22"), rule(port="5822"), rule(port="20:30"), rule(protocol="any"), rule(),
            rule(port="22", source="203.0.113.7"), rule(port="22", source="0.0.0.0/1"), rule(port="22", source="192.168.1.0/24"),
        ):
            with self.subTest(wanted):
                self.assert_refused("for SSH again", [wanted])
        self.assertTrue(self.plan([rule(port="22")], is_locked=False)[1])
        self.assertTrue(self.plan([rule(port="22", source="192.168.1.0/24")], home_network="192.168.1.0/24")[1])
        self.assert_refused("for SSH again", [rule(port="22")], home_network="192.168.1.0/24")
        self.assertTrue(self.plan([rule(port="22", source="100.64.0.9")])[1])
        self.assertTrue(self.plan([rule(protocol="udp", port="22")])[1])

    def test_never_refuses_the_tailnet(self):
        for wanted in (
            rule("deny", port="5822"), rule("deny"), rule("deny", source="100.64.0.0/10"), rule("deny", source="100.64.0.9"),
            rule("deny", source="96.0.0.0/4"), rule("deny", source="fd7a:115c:a1e0::1"), rule("deny", port="80"),
        ):
            with self.subTest(wanted):
                self.assert_refused("your tailnet too", [wanted], is_locked=False)
        self.assert_refused("name the address to refuse", [rule("deny")])
        self.assert_refused("100.64.0.9 has addresses of your tailnet", [rule("deny", source="100.64.0.9")])
        self.assertTrue(self.plan([rule("deny", source="203.0.113.7")])[1])

    def test_refuses_what_is_no_rule(self):
        for wanted in (
            rule(port="0"), rule(port="70000"), rule(port="90:80"), rule(port="80; reboot"), rule(source="$(id)"),
            rule(source="::/0"), rule(source="0.0.0.0/0"), rule(protocol="any", port="8000:8010"), rule("limit"), rule(protocol="icmp"),
        ):
            with self.subTest(wanted), self.assertRaises(rules.Refusal):
                self.plan([wanted])

    def test_keeps_the_rules_of_fleet(self):
        self.assert_refused("belongs to Fleet", remove=[WEB])
        self.assert_refused("belongs to Fleet", remove=[TAILNET])
        foreign = {**TAILNET, "comment": "mine"}
        with self.assertRaises(rules.Refusal) as caught:
            rules.plan(request(remove=[foreign]), [foreign], has_ipv6=True)
        self.assertIn("get in with this rule", str(caught.exception))

    def test_keeps_the_second_way_in_at_home(self):
        for wanted in (
            rule("deny", port="5822", source="192.168.1.0/24"), rule("deny", "any", source="192.168.0.0/16"),
            rule("deny", port="22", source="192.168.1.128/25"),
        ):
            with self.subTest(wanted):
                self.assert_refused("home network", [wanted], home_network="192.168.1.0/24")
        for wanted in (rule("deny", source="192.168.1.9"), rule("deny", port="80", source="192.168.1.0/24")):
            self.assertTrue(self.plan([wanted], home_network="192.168.1.0/24")[1])

    def test_an_edit_that_changes_nothing_does_nothing(self):
        both = self.plan([rule(port="8080")])[1]
        self.assertEqual(rules.plan(request([rule(port="8080")], both), both, has_ipv6=True), ([], []))
        removed, added = rules.plan(request([rule(port="8080")], both[:1]), both[:1], has_ipv6=True)
        self.assertEqual((removed, [entry["family"] for entry in added]), ([], ["ipv6"]))
        removed, added = rules.plan(request([rule(port="8081")], both), both, has_ipv6=True)
        self.assertEqual((len(removed), len(added)), (2, 2))

    def test_names_every_rule_of_an_application(self):
        first = {**NGINX, "protocol": "udp", "to_port": "137,138", "to_application": "Samba"}
        second = {**first, "protocol": "tcp", "to_port": "139,445"}
        removed, _ = rules.plan(request(remove=[first]), [first, second, NGINX], has_ipv6=True)
        self.assertEqual(removed, [first, second])
        self.assertEqual(len(rules.unique(rules.compose_command(entry, ["delete"]) for entry in removed)), 1)

    def test_refuses_a_second_rule_for_the_same(self):
        self.assert_refused("There is a rule for the same already", [rule(port="443")])

    def test_removes_both_families_at_once(self):
        other = {**LOGGED, "from_address": "0.0.0.0/0"}
        sixth = {**other, "family": "ipv6", "from_address": "::/0", "to_address": "::/0"}
        removed, _ = rules.plan(request(remove=[other]), [other, sixth], has_ipv6=True)
        self.assertEqual(len(removed), 2)
        self.assertEqual(len(rules.unique(rules.compose_command(entry, ["delete"]) for entry in removed)), 1)


def read_case(lines):
    """Each line is the family and what UFW writes after "### tuple ###"."""
    parts = [line.partition(" ") for line in lines]
    return [rule for family, _, text in parts for rule in rules.parse_rules(f"### tuple ### {text}", family)]


class Results(unittest.TestCase):
    """What all rules do together. The web app has the same table for its own judgement."""

    REASONS = {"internet": "open to the internet again", "tailnet": "closed to your tailnet", "home": "closed to your home network"}

    def judge(self, case):
        machine = {"is_locked": case.get("is_locked", True), "home_network": case.get("home_network", "")}
        rules.refuse_result(
            read_case(case["before"]), read_case(case["after"]), request(**machine), case.get("lets_in_by_default", False),
        )

    def test_judges_what_is_there_after_the_change(self):
        for case in json.loads((pathlib.Path(__file__).parent / "results.json").read_text()):
            with self.subTest(case["name"]):
                if case["refused"] is None:
                    self.judge(case)
                    continue
                with self.assertRaises(rules.Refusal) as caught:
                    self.judge(case)
                self.assertIn(self.REASONS[case["refused"]], str(caught.exception))

    def test_a_removal_that_uncovers_ssh_is_refused_and_names_the_rule(self):
        for family, everywhere in rules.ANYWHERE.items():
            shield, wide = read_case([
                f"{family} deny tcp 5822 {everywhere} any {everywhere} in", f"{family} allow tcp 5000:6000 {everywhere} any {everywhere} in",
            ])
            with self.subTest(family), self.assertRaises(rules.Refusal) as caught:
                rules.plan(request(remove=[shield]), [TAILNET, WEB, shield, wide], has_ipv6=True)
            self.assertIn("5000:6000", str(caught.exception))
            self.assertEqual(rules.plan(request(remove=[wide]), [TAILNET, WEB, shield, wide], has_ipv6=True), ([wide], []))
            edit = rule("deny", port="5822", source="203.0.113.7" if family == "ipv4" else "2001:db8::7")
            with self.assertRaises(rules.Refusal):
                rules.plan(request([edit], [shield]), [TAILNET, WEB, shield, wide], has_ipv6=True)

    def test_the_role_firewall_uncovers_nothing_either(self):
        shield, wide = read_case([
            f"ipv4 deny tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}", "ipv4 allow tcp 5000:6000 0.0.0.0/0 any 0.0.0.0/0 in",
        ])
        own = {**request(), "own": [{"interface": "tailscale0", "direction": "in"}, {"port": "80", "proto": "tcp"}]}
        with self.assertRaises(rules.Refusal):
            rules.plan_own(own, [TAILNET, WEB, shield, wide], True)
        rules.plan_own(own, [TAILNET, WEB, shield], True)
        rules.plan_own(own, [TAILNET, WEB, {**shield, "comment": "mine"}, wide], True)
        # What the role takes away in the same run lets nobody in.
        rules.plan_own(own, [TAILNET, WEB, shield, {**wide, "comment": rules.FLEET_COMMENT}], True)

    def test_a_lockdown_does_not_uncover_a_refusal_of_the_tailnet(self):
        public, refusal, tailnet = read_case([
            f"ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}", "ipv4 deny tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in",
            f"ipv4 allow any any 0.0.0.0/0 any 0.0.0.0/0 in_tailscale0 comment={FLEET_COMMENT}",
        ])
        own = {**request(), "own": [{"interface": "tailscale0", "direction": "in"}]}
        with self.assertRaises(rules.Refusal):
            rules.plan_own(own, [public, refusal, tailnet], True)
        rules.plan_own(own, [tailnet, public, refusal], True)

    def test_knows_the_rules_for_the_home_network_that_the_role_firewall_makes(self):
        network = "192.168.1.0/24"
        public, home, other = read_case([
            f"ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}",
            f"ipv4 allow tcp 5822 0.0.0.0/0 any {network} in comment={FLEET_COMMENT}",
            f"ipv4 deny tcp 23 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}",
        ])
        # With the pinned Ansible the port of Fleet is a number.
        own = {**request(home_network=network), "own": [{"interface": "tailscale0"}, {"from": network, "port": 5822, "proto": "tcp"}]}
        rules.plan_own(own, [TAILNET, home, other], True)
        rules.plan_own(own, [TAILNET, public], True)
        with self.assertRaises(rules.Refusal):
            rules.plan_own({**own, "own": own["own"][:1]}, [TAILNET, home], True)

    def test_many_rules_take_no_long_time(self):
        many = [f"ipv4 deny any any 0.0.0.0/0 any 198.18.{number // 256}.{number % 256} in" for number in range(5000)]
        before = read_case([*many, "ipv4 deny tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in"])
        rules.refuse_result(before, before[:-1], request())


def read_loaded(lines):
    parts = [line.partition(" ") for line in lines]
    return [rule for family in rules.ANYWHERE for rule in rules.read_loaded_ways(family, [text for one, _, text in parts if one == family])]


def rule_of_ssh():
    return read_case(["ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in"])[0]


class Loading(unittest.TestCase):
    """What UFW loads from its files with a change. The web app has the same table."""

    REASONS = {"line": "would then open SSH to the internet", "internet": "would then open SSH to the internet", "tailnet": "closed to your tailnet", "problem": "It could not be read"}

    def judge(self, case):
        machine = {"is_locked": case.get("is_locked", True), "home_network": case.get("home_network", "")}
        wanted = request(**machine)
        rules.refuse_loading(read_loaded(case["loaded"]), read_case(case["after"]), wanted)
        # The role asks fleet-audit only on a machine whose public SSH is closed.
        if wanted["is_locked"]:
            problems = case.get("problems", [])
            rules.refuse_openings({"status": "partial" if problems else "known", "value": case["openings"], "problems": problems}, wanted)

    def test_judges_what_the_files_would_open(self):
        for case in json.loads((pathlib.Path(__file__).parent / "loading.json").read_text()):
            with self.subTest(case["name"]):
                # The undo of a machine loads its files as they were before the change.
                refused = "problem" if "problems" in case else case.get("refused_by_role", case["refused"])
                if refused is None:
                    self.judge(case)
                    continue
                with self.assertRaises(rules.Refusal) as caught:
                    self.judge(case)
                self.assertIn(self.REASONS[refused], str(caught.exception))

    def test_refuses_what_the_audit_could_not_read(self):
        for found in (
            {"status": "unknown", "reason": "unexpected output", "detail": "/etc/default/ufw, line 9, is no setting"},
            {"status": "partial", "value": [], "problems": ["/etc/default/ufw, line 9, is no setting"]},
        ):
            with self.subTest(found["status"]), self.assertRaises(rules.Refusal) as caught:
                rules.refuse_openings(found, request())
            self.assertIn("line 9", str(caught.exception))

    def test_says_how_to_get_out(self):
        for place, advice in (
            ("/etc/default/ufw", "Set DEFAULT_INPUT_POLICY"), ("/etc/ufw/user.rules, line 38", "Take it out of /etc/ufw/user.rules, line 38 first"),
            ("this change", "Remove that rule first"),
        ):
            opening = {"family": "ipv4", "rule": f"x (in {place}, loaded at the next start)", "source": None, "ports": [22], "widens": True}
            with self.subTest(place), self.assertRaises(rules.Refusal) as caught:
                rules.refuse_openings({"status": "known", "value": [opening]}, request())
            self.assertIn(advice, str(caught.exception))
            rules.refuse_openings({"status": "known", "value": [{**opening, "widens": False}]}, request())

    def test_finds_what_has_opened_ssh(self):
        opening = {"family": "ipv4", "rule": "-A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT", "source": None, "ports": [5822]}
        later = {**opening, "rule": f"{opening['rule']} (in /etc/ufw/user.rules, loaded at the next start)"}
        with self.assertRaises(rules.Refusal):
            rules.refuse_new_openings(request(openings=[later], openings_now=[opening]))
        named = {**opening, "rule": opening["rule"].replace("-j", '-m comment --comment "(in x, loaded at the next start)" -j')}
        with self.assertRaises(rules.Refusal):
            rules.refuse_new_openings(request(openings_now=[named]))
        rules.refuse_new_openings(request(openings=[opening], openings_now=[opening]))
        rules.refuse_new_openings(request(openings=[], openings_now=[later, {**opening, "source": "100.64.0.0/10"}]))


class Program(unittest.TestCase):
    """The whole program, with files and answers of a machine."""

    USER_RULES = "### tuple ### allow tcp 8000 0.0.0.0/0 any 0.0.0.0/0 in\n### tuple ###\tallow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in\n"
    LOADED = "*filter\n:ufw-user-input - [0:0]\n-A ufw-user-input -p tcp -m tcp --dport 8000 -j ACCEPT\nCOMMIT\n"

    def run_program(self, user_rules, loaded, wanted, ipv6="no", user6_rules="", verb="plan", enabled="yes", found=None, on_ufw=None, on_copies=None, on_audit=None, has_ipv6_chains=True):
        """on_ufw is what a command of ufw does to the folder with the files, and on_copies what the audit says that it does."""
        commands = []

        def answer(command, **_):
            commands.append(command)
            output = loaded
            if command[0] == "ufw" and on_ufw:
                on_ufw(pathlib.Path(folder), command)
            if rules.AUDIT in command:
                planned = json.loads(base64.b64decode(command[-1]))
                with tempfile.TemporaryDirectory() as copies:
                    shutil.copytree(folder, copies, dirs_exist_ok=True)
                    after = []
                    for one in planned:
                        (on_copies or on_ufw or (lambda *_: None))(pathlib.Path(copies), ["ufw", *one])
                        after.append({path: hashlib.sha256(pathlib.Path(copies, pathlib.Path(path).name).read_bytes()).hexdigest() for path in rules.UFW_WRITES})
                if on_audit:
                    on_audit(pathlib.Path(folder))
                output = json.dumps({"sections": {"firewall": {"ssh_openings": found or {"status": "known", "value": []}}}, "files_after_commands": after})
            code = 1 if command[:2] == ["ip6tables", "-S"] and not has_ipv6_chains else 0
            return types.SimpleNamespace(returncode=code, stdout=output, stderr="")

        with tempfile.TemporaryDirectory() as folder:
            paths = {family: str(pathlib.Path(folder, family)) for family in rules.RULE_FILES}
            pathlib.Path(paths["ipv4"]).write_text(user_rules)
            pathlib.Path(paths["ipv6"]).write_text(user6_rules)
            pathlib.Path(folder, "before.rules").write_text("*filter\nCOMMIT\n")
            arguments = ["fleet-firewall-rules", verb, base64.b64encode(json.dumps(wanted).encode()).decode()]
            output = io.StringIO()
            settings = pathlib.Path(folder, "ufw.conf")
            settings.write_text(f"ENABLED={enabled}\n")
            with mock.patch.object(rules, "RULE_FILES", paths), mock.patch.object(rules, "UFW_SETTINGS", str(settings)), \
                    mock.patch.object(rules, "LOADED_FILES", (folder,)), mock.patch.object(rules, "UFW_WRITES", (*paths.values(), str(settings))), \
                    mock.patch.object(rules, "read_settings", return_value=(ipv6 == "yes", False)), \
                    mock.patch.object(rules.subprocess, "run", side_effect=answer), mock.patch.object(sys, "argv", arguments), \
                    contextlib.redirect_stdout(output):
                rules.main()
        return {**json.loads(output.getvalue()), "run": [" ".join(command) for command in commands if command[0] == "ufw"]}

    def test_gives_the_commands_of_a_plan_and_runs_none(self):
        answer = self.run_program(self.USER_RULES, self.LOADED, request(remove=rules.parse_rules(self.USER_RULES, "ipv4")[:1]))
        self.assertEqual(answer["commands"], [["--force", "delete", "allow", "in", "proto", "tcp", "from", "any", "to", "any", "port", "8000"]])
        self.assertEqual((answer["refusal"], answer["run"]), (None, []))
        own = {**request(), "own": [{"interface": "tailscale0", "direction": "in"}]}
        commands = [" ".join(command) for command in self.run_program("", "", own)["commands"]]
        self.assertEqual(commands[:3], ["allow in on tailscale0 from any to any comment fleet", "default deny incoming", "default allow outgoing"])

    def test_verify_answers_with_a_refusal(self):
        opening = {"family": "ipv4", "rule": "-A ufw-user-input -p tcp -m tcp --dport 22 -j ACCEPT", "source": None, "ports": [22]}
        self.assertIsNotNone(self.run_program("", "", request(openings_now=[opening]), verb="verify")["refusal"])
        self.assertIsNone(self.run_program("", "", request(openings=[opening], openings_now=[opening]), verb="verify")["refusal"])

    def test_judge_answers_with_a_refusal(self):
        opening = {"family": "ipv4", "rule": "x (in /etc/ufw/user.rules, line 3, loaded at the next start)", "source": None, "ports": [22], "widens": True}
        self.assertIsNotNone(self.run_program("", "", {**request(), "found": {"status": "known", "value": [opening]}}, verb="judge")["refusal"])
        self.assertIsNone(self.run_program("", "", {**request(), "found": {"status": "known", "value": []}}, verb="judge")["refusal"])

    def test_runs_ufw_only_when_the_audit_finds_nothing_new(self):
        wanted = request(remove=rules.parse_rules(self.USER_RULES, "ipv4")[:1])
        opening = {"family": "ipv4", "rule": "x (in /etc/ufw/user.rules, line 3, loaded at the next start)", "source": None, "ports": [22], "widens": True}
        for found in ({"status": "known", "value": [opening]}, {"status": "partial", "value": [], "problems": ["a line"]}, {"status": "unknown", "reason": "x"}):
            with self.subTest(found["status"]):
                answer = self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply", found=found)
                self.assertEqual((answer["has_run_ufw"], answer["run"]), (False, []))
                self.assertIsNotNone(answer["refusal"])
        # The ufw of the test answers and changes nothing.
        answer = self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply")
        self.assertTrue(answer["has_run_ufw"])
        self.assertIn("UFW did not do all of it", answer["refusal"])

        def delete(folder, _):
            (folder / "ipv4").write_text(self.USER_RULES.splitlines()[1])

        self.assertIsNone(self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply", on_ufw=delete)["refusal"])

    def test_stops_when_ufw_wrote_something_else_than_expected(self):
        """Such as when somebody puts a line into the file that UFW has just written."""
        wanted = request(remove=rules.parse_rules(self.USER_RULES, "ipv4")[:1])

        def delete(folder, _):
            (folder / "ipv4").write_text(self.USER_RULES.splitlines()[1])

        def delete_and_open(folder, command):
            delete(folder, command)
            (folder / "ipv6").write_text("-A ufw6-user-input -p tcp --dport 5822 -j ACCEPT\n")

        answer = self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply", on_ufw=delete_and_open, on_copies=delete)
        self.assertIn("Somebody else changed a file of UFW", answer["refusal"])
        self.assertTrue(answer["has_run_ufw"])
        # Turning UFW on writes more than the same command does to its copies, where it is on already.
        answer = self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply", enabled="no", on_ufw=delete_and_open, on_copies=delete)
        self.assertIsNone(answer["refusal"])
        # While public SSH is open nobody asks the audit.
        answer = self.run_program(self.USER_RULES, self.LOADED, {**wanted, "is_locked": False}, verb="apply", on_ufw=delete_and_open, on_copies=delete)
        self.assertIsNone(answer["refusal"])

    def test_says_that_a_file_changed_and_not_that_the_change_opens_ssh(self):
        opening = {"family": "ipv4", "rule": "x (in this change, loaded at the next start)", "source": None, "ports": [22], "widens": True}
        wanted = request(remove=rules.parse_rules(self.USER_RULES, "ipv4")[:1])
        for on_audit, expected in ((None, "Remove that rule first"), (lambda folder: (folder / "before.rules").write_text("x"), "Somebody else changed")):
            answer = self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply", found={"status": "known", "value": [opening]}, on_audit=on_audit)
            self.assertIn(expected, answer["refusal"])
            self.assertEqual(answer["run"], [])

    def test_stops_when_somebody_else_writes_a_file(self):
        wanted = request([rule(port="8080"), rule(port="8081")])
        answer = self.run_program("", "", wanted, verb="apply", on_ufw=lambda folder, _: (folder / "before.rules").write_text("*filter\n-A x\nCOMMIT\n"))
        self.assertEqual(len(answer["run"]), 1)
        self.assertIn("Somebody else changed a file", answer["refusal"])

    def test_leaves_out_the_rules_of_ipv6_while_ufw_does_not_use_it(self):
        other = "### tuple ### allow tcp 8001 ::/0 any ::/0 in\n"
        wanted = request(remove=rules.parse_rules(other, "ipv6"))
        self.assertEqual(self.run_program("", "", wanted, user6_rules=other)["changes"], [])
        self.assertEqual(len(self.run_program("", "", wanted, ipv6="yes", user6_rules=other)["changes"]), 1)

    def test_loads_the_files_first_after_ipv6_was_turned_on_again(self):
        own = {**request(), "own": [{"interface": "tailscale0", "direction": "in"}]}
        self.assertEqual(self.run_program("", "", own, ipv6="yes", has_ipv6_chains=False)["commands"][0], ["reload"])
        for changes in ({}, {"ipv6": "yes"}, {"has_ipv6_chains": False, "enabled": "no"}):
            with self.subTest(changes):
                self.assertNotIn(["reload"], self.run_program("", "", own, **changes)["commands"])
        refusal = self.run_program("", "", request([rule(port="8080")]), ipv6="yes", has_ipv6_chains=False)["refusal"]
        self.assertIn("sudo fleet-rollback load", refusal)

    def test_an_edit_opens_nothing_between_its_two_commands(self):
        shield, single = read_case([
            f"ipv4 deny any any 0.0.0.0/0 any 203.0.113.0/24 in comment={rules.OWNER_COMMENT.encode().hex()}",
            "ipv4 allow tcp 5822 0.0.0.0/0 any 203.0.113.9 in",
        ])
        edit = request([rule("deny", port="1:9000", source="203.0.113.0/24")], [shield])
        with self.assertRaises(rules.Refusal) as caught:
            rules.plan(edit, [shield, single], True)
        self.assertIn("first takes the old rule away", str(caught.exception))


class Commands(unittest.TestCase):
    def test_no_comment_of_the_machine_is_in_a_command(self):
        self.assertEqual(LOGGED["comment"], HOSTILE_COMMENT)
        self.assertEqual(
            rules.compose_command(LOGGED, ["delete"]),
            ["ufw", "delete", "allow", "in", "log", "proto", "tcp", "from", "198.51.100.0/24", "to", "any", "port", "9000:9010"],
        )

    def test_names_an_application(self):
        self.assertEqual(
            rules.compose_command(NGINX, ["delete"]),
            ["ufw", "delete", "allow", "in", "from", "any", "to", "any", "app", "Nginx Full"],
        )

    def test_text_of_the_machine_has_no_control_characters(self):
        self.assertNotIn("\x1b", rules.describe({**LOGGED, "comment": "\x1b[2Jgone"}))


if __name__ == "__main__":
    unittest.main()
