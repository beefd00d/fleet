"""Tests that the firewall lets exactly the network of the worker through to Tailscale SSH and the log servers."""

import pathlib
import re
import unittest

ROLES = pathlib.Path(__file__).parents[2]
LONGEST_INTERFACE_NAME = 15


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

    def test_the_worker_reaches_only_ssh_and_the_login_of_the_log_servers(self):
        template = (ROLES / "firewall/templates/docker-rules.j2").read_text(encoding="utf-8")
        rules = re.findall(r"^-A fleet-tailnet .*$", template, re.MULTILINE)
        exceptions = [rule for rule in rules if rule.endswith("-j RETURN")]
        self.assertEqual([re.search(r"--dport (\d+)", rule).group(1) for rule in exceptions], ["22", "9427"])
        for rule in exceptions:
            self.assertIn(" -d 100.64.0.0/10 -i {{ firewall_worker_bridge }} -o tailscale0 ", rule)
        self.assertEqual(rules[:len(exceptions)], exceptions)


if __name__ == "__main__":
    unittest.main()
