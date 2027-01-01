"""Tests that the firewall lets exactly the network of the worker through to Tailscale SSH and the log servers.

Needs the Python of Ansible, for jinja2."""

import itertools
import pathlib
import re
import unittest

import jinja2

ROLES = pathlib.Path(__file__).parents[2]
LONGEST_INTERFACE_NAME = 15
TAILNET = {"ipv4": "100.64.0.0/10", "ipv6": "fd7a:115c:a1e0::/48"}


class WorkerNetwork(unittest.TestCase):
    def setUp(self):
        self.compose = (ROLES / "fleet_app/files/compose.yaml").read_text(encoding="utf-8")
        variables = (ROLES / "firewall/vars/main.yml").read_text(encoding="utf-8")
        self.bridge = re.search(r"^firewall_worker_bridge: (\S+)$", variables, re.MULTILINE).group(1)

    def test_the_bridge_has_the_name_that_the_firewall_lets_through(self):
        bridges = re.findall(r"com\.docker\.network\.bridge\.name: (\S+)", self.compose)
        self.assertEqual(bridges, [self.bridge])
        self.assertLessEqual(len(self.bridge), LONGEST_INTERFACE_NAME)
        self.assertTrue(self.bridge.startswith("br-"))

    def test_only_the_worker_is_on_its_network(self):
        services = self.compose[self.compose.index("\nservices:"):self.compose.index("\nnetworks:")]
        users = {
            service: re.findall(r"^      - (private|worker)$", text, re.MULTILINE)
            for service, text in re.findall(r"^  (\w+):\n((?:    .*\n|\n)+)", services, re.MULTILINE)
        }
        self.assertEqual(users, {"web": ["private"], "worker": ["worker"]})
        shared = self.compose[:self.compose.index("\nservices:")]
        self.assertNotIn("networks:", shared)

    def test_the_rules_for_containers_on_every_kind_of_machine(self):
        environment = jinja2.Environment(trim_blocks=True, undefined=jinja2.StrictUndefined, autoescape=False)
        environment.filters["bool"] = bool
        template = environment.from_string(
            (ROLES / "firewall/templates/docker-rules.j2").read_text(encoding="utf-8"))
        own = "-m comment --comment fleet -j"
        for is_central, (family, tailnet) in itertools.product((True, False), TAILNET.items()):
            with self.subTest(is_central=is_central, family=family):
                text = template.render(
                    docker_rules_family=family, fleet_firewall_allows_worker_ssh=is_central,
                    firewall_is_web=False, firewall_worker_bridge=self.bridge)
                exceptions = [
                    f"-A fleet-tailnet -d {tailnet} -i {self.bridge} -o tailscale0 -p tcp -m tcp --dport {port} {own} RETURN"
                    for port in (22, 9427) if is_central and family == "ipv4"
                ]
                closed = [f"-A fleet-tailnet -o tailscale0 -p tcp -m tcp --dport 22 {own} DROP"]
                for port in (5514, 9427):
                    closed += [
                        f"-A fleet-tailnet -o tailscale0 -p tcp -m tcp --dport {port} {own} DROP",
                        "-A fleet-tailnet ! -i tailscale0 -p tcp -m conntrack --ctstate DNAT "
                        f"--ctorigdst {tailnet} --ctorigdstport {port} --ctdir ORIGINAL {own} DROP",
                    ]
                rules = [line for line in text.splitlines() if line.startswith("-A fleet-tailnet ")]
                self.assertEqual(rules, exceptions + closed)


if __name__ == "__main__":
    unittest.main()
