"""Tests for what fleet-firewall-rules refuses and which commands it gives to UFW. They change no firewall."""

import base64
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import pathlib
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
        own = {**request(), "rules": [{"interface": "tailscale0", "direction": "in"}, {"port": "80", "proto": "tcp"}]}
        with self.assertRaises(rules.Refusal):
            rules.judge_own(own, [TAILNET, WEB, shield, wide], True)
        rules.judge_own(own, [TAILNET, WEB, shield], True)
        rules.judge_own(own, [TAILNET, WEB, {**shield, "comment": "mine"}, wide], True)
        # What the role takes away in the same run lets nobody in.
        rules.judge_own(own, [TAILNET, WEB, shield, {**wide, "comment": rules.FLEET_COMMENT}], True)

    def test_a_lockdown_does_not_uncover_a_refusal_of_the_tailnet(self):
        public, refusal, tailnet = read_case([
            f"ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}", "ipv4 deny tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in",
            f"ipv4 allow any any 0.0.0.0/0 any 0.0.0.0/0 in_tailscale0 comment={FLEET_COMMENT}",
        ])
        own = {**request(), "rules": [{"interface": "tailscale0", "direction": "in"}]}
        with self.assertRaises(rules.Refusal):
            rules.judge_own(own, [public, refusal, tailnet], True)
        rules.judge_own(own, [tailnet, public, refusal], True)

    def test_knows_the_rules_for_the_home_network_that_the_role_firewall_makes(self):
        network = "192.168.1.0/24"
        public, home, other = read_case([
            f"ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}",
            f"ipv4 allow tcp 5822 0.0.0.0/0 any {network} in comment={FLEET_COMMENT}",
            f"ipv4 deny tcp 23 0.0.0.0/0 any 0.0.0.0/0 in comment={FLEET_COMMENT}",
        ])
        # With the pinned Ansible the port of Fleet is a number.
        own = {**request(home_network=network), "rules": [{"interface": "tailscale0"}, {"from": network, "port": 5822, "proto": "tcp"}]}
        rules.judge_own(own, [TAILNET, home, other], True)
        rules.judge_own(own, [TAILNET, public], True)
        with self.assertRaises(rules.Refusal):
            rules.judge_own({**own, "rules": own["rules"][:1]}, [TAILNET, home], True)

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

    REASONS = {"line": "this in them would then open SSH", "internet": "remove that one first", "tailnet": "closed to your tailnet"}

    def judge(self, case):
        machine = {"is_locked": case.get("is_locked", True), "home_network": case.get("home_network", "")}
        rules.refuse_loading(
            read_loaded(case["loaded"]), read_case(case["before"]), read_case(case["after"]), request(openings=case["openings"], **machine),
        )

    def test_judges_what_the_files_would_open(self):
        for case in json.loads((pathlib.Path(__file__).parent / "loading.json").read_text()):
            with self.subTest(case["name"]):
                if case["refused"] is None:
                    self.judge(case)
                    continue
                with self.assertRaises(rules.Refusal) as caught:
                    self.judge(case)
                self.assertIn(self.REASONS[case["refused"]], str(caught.exception))

    def test_a_plan_looks_at_what_is_loaded(self):
        web, opening = read_case(["ipv4 allow tcp 8000 0.0.0.0/0 any 0.0.0.0/0 in", "ipv4 allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in"])
        loaded = read_loaded(["ipv4 -A ufw-user-input -i tailscale0 -j ACCEPT", "ipv4 -A ufw-user-input -p tcp -m tcp --dport 8000 -j ACCEPT"])
        present = [TAILNET, web, opening]
        for wanted in (request(remove=[web]), request([rule("deny", source="203.0.113.7")]), request([rule(port="8080")])):
            with self.subTest(wanted), self.assertRaises(rules.Refusal):
                rules.plan(wanted, present, True, loaded=loaded)
        self.assertEqual(rules.plan(request(remove=[opening]), present, True, loaded=loaded), ([opening], []))
        self.assertEqual(rules.plan(request(), present, True, loaded=loaded), ([], []))

    def test_the_role_firewall_loads_nothing_that_opens_ssh(self):
        loaded = read_loaded(["ipv4 -A ufw-user-input -i tailscale0 -j ACCEPT"])
        raw = {"family": "ipv4", "rule": "-A ufw-user-input -p tcp --dport 5822 -j ACCEPT (in /etc/ufw/user.rules, loaded at the next start)",
               "source": None, "ports": [5822]}
        in_ipv6 = {**raw, "family": "ipv6", "rule": "-A ufw6-before-input -p tcp --dport 22 -j ACCEPT (in /etc/ufw/before6.rules, loaded at the next start)"}
        policy = {**raw, "rule": "-P INPUT ACCEPT (in /etc/default/ufw, loaded at the next start)"}
        not_started = {**raw, "rule": "UFW does not start with the machine, so nothing is closed after the next start"}

        def judge(openings, existing=(TAILNET,), now=loaded, guarded=(), wanted=({"interface": "tailscale0", "direction": "in"},)):
            own = {**request(openings=openings), "rules": wanted}
            rules.judge_own_loading(own, list(existing), now, True, guarded)

        judge([])
        # The role puts both right. Its undo would load a default that is only in the file.
        open_now = {**policy, "rule": "-P INPUT ACCEPT"}
        judge([open_now, policy, not_started])
        # UFW is off, so a line in its files makes nothing worse.
        judge([open_now, {**open_now, "family": "ipv6"}, raw, in_ipv6], now=[])
        # Unless something else keeps SSH out.
        refusing = [rule("deny", port=str(port), source=None) for port in (22, 5822)]
        refusing = [one for wanted in refusing for one in rules.expand(wanted, True)]
        on_one_card = [{**one, "interface_in": "eth0"} for one in refusing]
        for now, guarded in (([], ["ipv4"]), (refusing, []), (on_one_card, [])):
            judge([open_now, policy], [TAILNET, *refusing], now=now, guarded=guarded)
            for openings in ([open_now, raw], [open_now, policy]):
                with self.subTest([now, guarded, openings]), self.assertRaises(rules.Refusal):
                    judge(openings, now=now, guarded=guarded)
        # Refused for one sender, and open for everybody else.
        judge([open_now, raw], now=[one for one in rules.expand(rule("deny", port="5822", source="203.0.113.7"), True)])
        # A role that changes no rule: only its undo loads the files, as they are.
        judge([], wanted=None)
        for openings, existing in (([raw], [TAILNET]), ([], [TAILNET, rule_of_ssh()]), ([], [])):
            with self.subTest([openings, existing]), self.assertRaises(rules.Refusal):
                judge(openings, existing, wanted=None)
        for openings in ([raw], [in_ipv6], [policy], [{**open_now, "family": "ipv6"}, raw], [{**open_now, "closed_interfaces": ["eth0"]}, raw]):
            with self.subTest(openings), self.assertRaises(rules.Refusal) as caught:
                judge(openings)
            self.assertIn("would then open SSH to the internet", str(caught.exception))
        # A rule of an older Fleet goes away in the same run, but only after the files were loaded with it.
        for comment in (rules.FLEET_COMMENT, "mine"):
            with self.subTest(comment), self.assertRaises(rules.Refusal):
                judge([], [TAILNET, {**rule_of_ssh(), "comment": comment}])
        # Nothing is closed yet.
        judge([raw], [TAILNET, rule_of_ssh()], read_loaded(["ipv4 -A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT"]))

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

    def run_program(self, user_rules, loaded, wanted, ipv6="no", user6_rules="", verb="plan", enabled="yes", has_guard=False, default_accept=False):
        def answer(command, **_):
            is_missing = "mangle" in command and not has_guard
            return types.SimpleNamespace(returncode=int(is_missing), stdout=loaded, stderr="")

        with tempfile.TemporaryDirectory() as folder:
            paths = {family: str(pathlib.Path(folder, family)) for family in rules.RULE_FILES}
            pathlib.Path(paths["ipv4"]).write_text(user_rules)
            pathlib.Path(paths["ipv6"]).write_text(user6_rules)
            arguments = ["fleet-firewall-rules", verb, base64.b64encode(json.dumps(wanted).encode()).decode()]
            output = io.StringIO()
            settings = pathlib.Path(folder, "ufw.conf")
            settings.write_text(f"ENABLED={enabled}\n")
            with mock.patch.object(rules, "RULE_FILES", paths), mock.patch.object(rules, "UFW_SETTINGS", str(settings)), \
                    mock.patch.object(rules, "read_settings", return_value=(ipv6 == "yes", default_accept)), \
                    mock.patch.object(rules.subprocess, "run", side_effect=answer), mock.patch.object(sys, "argv", arguments), \
                    contextlib.redirect_stdout(output):
                rules.main()
        return json.loads(output.getvalue())

    def test_reads_what_is_loaded(self):
        web = rules.parse_rules(self.USER_RULES, "ipv4")[0]
        wanted = request(remove=[web])
        self.assertIn("port 5822", self.run_program(self.USER_RULES, self.LOADED, wanted)["refusal"])
        both = self.LOADED.replace("COMMIT", "-A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT\nCOMMIT")
        self.assertIsNone(self.run_program(self.USER_RULES, both, wanted)["refusal"])
        self.assertIsNone(self.run_program(self.USER_RULES, "*filter\nCOMMIT\n", wanted, enabled="no")["refusal"])
        # After a reload that was cut off.
        self.assertIsNotNone(self.run_program(self.USER_RULES, self.LOADED, wanted, enabled="no")["refusal"])
        self.assertIsNotNone(self.run_program(self.USER_RULES, "*filter\nCOMMIT\n", wanted)["refusal"])
        # Flushed, and closed all the same.
        for loaded, has_guard in (("*filter\n:INPUT DROP [0:0]\nCOMMIT\n", False), ("*filter\nCOMMIT\n", True)):
            with self.subTest([loaded, has_guard]):
                self.assertIsNotNone(self.run_program(self.USER_RULES, loaded, wanted, enabled="no", has_guard=has_guard)["refusal"])

    def test_a_default_that_lets_in_counts_as_open_only_when_it_is_loaded(self):
        web = self.USER_RULES.splitlines()[0]
        open_now = {"family": "ipv4", "rule": "-P INPUT ACCEPT", "source": None, "ports": None}
        in_file = {**open_now, "rule": "-P INPUT ACCEPT (in /etc/default/ufw, loaded at the next start)"}
        for openings, has_guard, is_refused in (([open_now, in_file], False, False), ([open_now, in_file], True, True), ([in_file], False, True)):
            with self.subTest([openings, has_guard]):
                wanted = request(remove=rules.parse_rules(web, "ipv4"), openings=openings)
                refusal = self.run_program(web, self.LOADED, wanted, has_guard=has_guard, default_accept=True)["refusal"]
                self.assertEqual(refusal is not None, is_refused, refusal)
        # Open for one family only.
        wanted = request(remove=rules.parse_rules(web, "ipv4"), openings=[open_now, {**in_file, "family": "ipv6"}])
        self.assertIsNotNone(self.run_program(web, self.LOADED, wanted, ipv6="yes", default_accept=True)["refusal"])
        # Nothing is closed, and the default still lets the home network in.
        ssh = "### tuple ### allow tcp 5822 0.0.0.0/0 any 0.0.0.0/0 in"
        wanted = request(remove=rules.parse_rules(ssh, "ipv4"), is_locked=False, home_network="192.168.1.0/24")
        self.assertIsNone(self.run_program(ssh, self.LOADED, wanted, default_accept=True)["refusal"])

    def test_verify_answers_with_a_refusal(self):
        opening = {"family": "ipv4", "rule": "-A ufw-user-input -p tcp -m tcp --dport 22 -j ACCEPT", "source": None, "ports": [22]}
        self.assertIsNotNone(self.run_program("", "", request(openings_now=[opening]), verb="verify")["refusal"])
        self.assertIsNone(self.run_program("", "", request(openings=[opening], openings_now=[opening]), verb="verify")["refusal"])

    def test_says_whether_it_has_touched_anything(self):
        wanted = request(remove=rules.parse_rules(self.USER_RULES, "ipv4")[:1])
        self.assertFalse(self.run_program(self.USER_RULES, self.LOADED, wanted, verb="apply")["has_run_ufw"])
        # The ufw of the test answers and changes nothing.
        answer = self.run_program(self.USER_RULES.splitlines()[0], self.LOADED, wanted, verb="apply")
        self.assertTrue(answer["has_run_ufw"])
        self.assertIn("UFW did not do all of it", answer["refusal"])

    def test_leaves_out_the_rules_of_ipv6_while_ufw_does_not_use_it(self):
        first = self.USER_RULES.splitlines()[0]
        wanted = request(remove=rules.parse_rules(first, "ipv4"))
        opening = "### tuple ### allow tcp 5822 ::/0 any ::/0 in\n"
        self.assertIsNone(self.run_program(first, self.LOADED, wanted, user6_rules=opening)["refusal"])
        self.assertIsNotNone(self.run_program(first, self.LOADED, wanted, ipv6="yes", user6_rules=opening)["refusal"])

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
