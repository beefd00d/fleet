"""Renders the role's variables with Ansible for made-up nodes, and compares the rules. Needs ansible-playbook in the PATH."""

import json
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

ROLE = pathlib.Path(__file__).parents[1]
BOOTSTRAP = ROLE.parents[1]
SHOWN = [
    "first_rules", "last_rules", "missing_first", "missing_last", "stale", "has_policy", "may_change", "waking_guests",
    "internal", "closed_interfaces", "public", "owner_rules", "setting_problems",
]
# A public address has to be one that is in use, because Python calls the ones for documentation private.
PUBLIC_IPV4 = "1.1.1.1"
PUBLIC_IPV6 = "2606:4700:4700::1111"
CLOSED_TCP = "111,22,3128,5822,5900:5999,60000:60050,8006"
MARK = "fleet"


def interface(name, *addresses, kind=None, master=None, parent=None):
    link = {"ifname": name, "addr_info": [{"local": address} for address in addresses]}
    if kind:
        link["linkinfo"] = {"info_kind": kind}
    if master:
        link["master"] = master
    if parent:
        link["link"] = parent
    return link


def bridge(name, *addresses):
    return interface(name, *addresses, kind="bridge")


LINK_LOCAL = "fe80::1"
UPLINK = [interface("lo", "127.0.0.1", "::1"), interface("eno1", master="vmbr0"), interface("tailscale0", "100.64.0.9", kind="tun")]
RENTED = [*UPLINK, bridge("vmbr0", PUBLIC_IPV4, PUBLIC_IPV6, LINK_LOCAL)]
NAT_BRIDGE = [bridge("vmbr1", "10.20.0.1", LINK_LOCAL), interface("tap101i0", kind="tun", master="vmbr1"),
              interface("veth102i0", kind="veth", master="vmbr1")]


def accept(**matches):
    return {"action": "ACCEPT", **matches}


def drop(name, tcp=CLOSED_TCP):
    return [{"action": "DROP", "iface": name, "proto": "tcp", "dport": tcp},
            {"action": "DROP", "iface": name, "proto": "udp", "dport": "111"}]


TAILNET = accept(iface="tailscale0")
ALWAYS = [accept(macro="Ping"), accept(proto="udp", sport="67", dport="68"), accept(proto="udp", sport="547", dport="546"),
          accept(proto="icmpv6", dport="130")]
OLD_RULES = [TAILNET, *drop("vmbr0", tcp="111,22,3128,5822,5900:5999,8006")]


def in_panel(rules, mark=MARK, start=0):
    return [{"type": "in", "enable": 1, "pos": start + index, "comment": mark, **rule} for index, rule in enumerate(rules)]


def node(interfaces, public=("vmbr0",), routes=None, cluster=None, cluster_rules=(), node_options=None, node_rules=(),
         guests=(), **settings):
    """The variables that the tasks register, as a node answers them."""
    routes = [{"dst": "default", "dev": name} for name in public] if routes is None else routes
    answers = [cluster or {"digest": "da39"}, list(cluster_rules), node_options or {"digest": "da39"}, list(node_rules)]
    network = [interfaces, routes, []]
    return {
        "fleet_hosting": "provider", "fleet_home_network": "", "proxmox_node_name": "atlas", "ansible_connection": "local",
        "proxmox_firewall_interfaces": {"stdout": json.dumps(list(public))},
        "proxmox_firewall_network": {"results": [{"stdout": json.dumps(answer)} for answer in network]},
        "proxmox_firewall_sshd": {"stdout_lines": ["port 22", "port 5822", "permitrootlogin without-password"]},
        "proxmox_firewall_answers": {"results": [{"stdout": json.dumps(answer)} for answer in answers]},
        "proxmox_firewall_guest_files": {"stdout_lines": list(guests)},
        **settings,
    }


NEXT_RULES = {"node_rules": in_panel([TAILNET, *drop("vmbr0")]), "cluster_rules": in_panel([*ALWAYS, accept(iface="vmbr1")])}
ON = {"enable": 1, "policy_in": "ACCEPT"}
NODES = {
    "rented": node(RENTED),
    "home": node([*UPLINK, bridge("vmbr0", "192.168.1.5", PUBLIC_IPV6), *NAT_BRIDGE], fleet_hosting="home",
                 fleet_home_network="192.168.1.0/24"),
    "nat": node([*RENTED, *NAT_BRIDGE]),
    "ipv6_only": node([*UPLINK, bridge("vmbr0", PUBLIC_IPV6, LINK_LOCAL)]),
    "ipv6_elsewhere": node([*RENTED, interface("eno2", PUBLIC_IPV6)], public=("eno2", "vmbr0")),
    # Interfaces of every kind that are not simply a bridge for guests.
    "many_interfaces": node([
        *RENTED,
        bridge("routed", PUBLIC_IPV4), interface("fwpr103p0", kind="veth", master="routed"),
        bridge("second", PUBLIC_IPV4), interface("eno2", master="second"),
        bridge("storage", "10.0.0.5", LINK_LOCAL), interface("eno3", master="storage"),
        bridge("unnumbered", LINK_LOCAL), interface("bond0", kind="bond", master="unnumbered"),
        bridge("backup", "10.0.1.5"), bridge("fwbr103i0", LINK_LOCAL),
        bridge("aware"), interface("aware.10", "10.10.0.1", kind="vlan", parent="aware"),
        bridge("tagged", "10.11.0.1"), interface("aware.20", kind="vlan", parent="aware", master="tagged"),
        interface("vmbr0.30", "10.12.0.1", kind="vlan", parent="vmbr0"),
        # A guest with a firewall has a bridge of its own between, and SDN connects a bridge to one with a way out in the same way.
        bridge("guarded", "10.13.0.1"), interface("fwpr105p0", kind="veth", master="guarded", parent="fwln105i0"),
        interface("fwln105i0", kind="veth", master="fwbr105i0", parent="fwpr105p0"), bridge("fwbr105i0"),
        interface("tap105i0", kind="tun", master="fwbr105i0"),
        bridge("zone", "10.14.0.1"), interface("ln_zone", kind="veth", master="zone", parent="pr_zone"),
        interface("pr_zone", kind="veth", master="vmbr0v10", parent="ln_zone"), bridge("vmbr0v10"),
        interface("eno1.10", kind="vlan", parent="eno1", master="vmbr0v10"),
        bridge("office", "10.15.0.1"), interface("tap0", kind="tun", master="office"),
        interface("ovsguests", "10.0.2.1", kind="openvswitch"),
        interface("wg0", "10.0.3.1", kind="wireguard"), bridge("br-0a1b2c3d4e5f", "172.18.0.1", PUBLIC_IPV6),
        bridge("docker0", "172.17.0.1"),
    ], public=("br-0a1b2c3d4e5f", "routed", "second", "vmbr0"),
        routes=[{"dst": "default", "dev": "vmbr0"}, {"dst": "default", "table": "100", "nexthops": [{"dev": "backup"}, {"dev": "vmbr0"}]}]),
    "old_rules": node([*RENTED, *NAT_BRIDGE], cluster=ON, node_options={"nf_conntrack_allow_invalid": 1, "enable": 1},
                      node_rules=in_panel(OLD_RULES)),
    "done": node([*RENTED, *NAT_BRIDGE], cluster={"enable": 1, "policy_in": "DROP"}, **NEXT_RULES),
    "owner_rules": node(
        [*RENTED, *NAT_BRIDGE], cluster={"enable": 1, "policy_in": "DROP"},
        node_rules=[*in_panel([accept(proto="tcp", dport="25")], mark="mail"), *in_panel(OLD_RULES, start=1)],
        cluster_rules=[{"type": "group", "action": "web", "enable": 1, "pos": 0},
                       {"type": "in", "action": "DROP", "iface": "vmbr1", "proto": "tcp", "dport": "22", "enable": 1, "pos": 1}]),
    # Proxmox's panel puts a new rule on top. Here one opens the panel, and a run was cut off before it moved a rule.
    "moved": node([*RENTED, *NAT_BRIDGE], cluster={"enable": 1, "policy_in": "DROP"},
                  node_rules=[*in_panel([accept(proto="tcp", dport="8006")], mark="mine"),
                              *in_panel([TAILNET, *drop("vmbr0")], start=1)],
                  cluster_rules=[*in_panel([accept(iface="vmbr1")]),
                                 *in_panel([{"action": "DROP", "iface": "vmbr1"}], mark="mine", start=1),
                                 *in_panel([*ALWAYS], start=2)]),
    # What the run then leaves.
    "owner_on_datacenter": node([*RENTED, *NAT_BRIDGE], cluster={"enable": 1, "policy_in": "DROP"},
                                node_rules=[*NEXT_RULES["node_rules"], *in_panel([accept(proto="tcp", dport="8006")], mark="mine", start=3)],
                                cluster_rules=[*in_panel([accept(proto="tcp", dport="443")], mark="mine"),
                                               *in_panel([*ALWAYS, accept(iface="vmbr1")], start=1)]),
    "only_on_datacenter": node(RENTED, cluster=ON, cluster_rules=in_panel(ALWAYS)),
    "nftables": node(RENTED, cluster=ON, node_options={"enable": 1, "nftables": 1}, node_rules=in_panel(OLD_RULES)),
    "wrong_network": node(RENTED, fleet_hosting="home", fleet_home_network="1.1.1.0/24"),
    "switched_off": node([*RENTED, *NAT_BRIDGE], cluster={"enable": 1, "policy_in": "DROP"},
                         node_rules=NEXT_RULES["node_rules"],
                         cluster_rules=[{**rule, "enable": 0} if rule["pos"] == 0 else rule for rule in NEXT_RULES["cluster_rules"]]),
    "only_a_default": node(RENTED, cluster={"policy_in": "ACCEPT", "digest": "da39"}),
    "of_somebody_else": node(RENTED, cluster={"enable": 1}, cluster_rules=in_panel([accept(proto="tcp", dport="8006")], mark="mine")),
    "waiting_guest": node(RENTED, guests=["/etc/pve/firewall/104.fw"]),
    "chosen": node([*RENTED, *NAT_BRIDGE, bridge("vmbr2", "10.30.0.1")], proxmox_firewall_internal_interfaces=["vmbr2"],
                   proxmox_firewall_open_ports=["443/tcp", "61000:62000/udp"]),
    "none_chosen": node([*RENTED, *NAT_BRIDGE], proxmox_firewall_internal_interfaces=[]),
    "wrong_ports": node(RENTED, proxmox_firewall_open_ports=["8006/tcp", "1:65535/udp", "443", "9:8/tcp", "70000/tcp", 25],
                        shown=["setting_problems"]),
}


def run_role(folder, tasks_from, inventory, extra_variables=None):
    # Without the roles that it depends on, which stop on a machine that is not a node.
    copy = folder / "roles/proxmox_firewall"
    for part in ("defaults", "filter_plugins", "tasks", "vars"):
        shutil.copytree(ROLE / part, copy / part, ignore=shutil.ignore_patterns("__pycache__"))
    shutil.copy(ROLE / "tests/show.yml", copy / "tasks/show.yml")
    playbook = [{"hosts": "all", "gather_facts": False, "tasks": [
        {"ansible.builtin.include_role": {"name": "proxmox_firewall", "tasks_from": tasks_from}}]}]
    (folder / "playbook.yml").write_text(json.dumps(playbook), encoding="utf-8")
    (folder / "hosts.json").write_text(json.dumps({"all": {"hosts": inventory}}), encoding="utf-8")
    environment = {**os.environ, "ANSIBLE_ROLES_PATH": str(folder / "roles"), "ANSIBLE_LOCAL_TEMP": str(folder / "temporary"),
                   "ANSIBLE_HOME": str(folder), "ANSIBLE_NOCOLOR": "1", "ANSIBLE_CONFIG": str(BOOTSTRAP / "ansible.cfg")}
    result = subprocess.run(["ansible-playbook", "--inventory", folder / "hosts.json", folder / "playbook.yml",
                             "--extra-vars", json.dumps(extra_variables or {})],
                            capture_output=True, text=True, env=environment, check=False)
    if result.returncode:
        raise AssertionError(result.stdout + result.stderr)
    return result.stdout


class Rules(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with tempfile.TemporaryDirectory() as name:
            folder = pathlib.Path(name)
            inventory = {node_name: {"shown": SHOWN, **variables, "shown_folder": name} for node_name, variables in NODES.items()}
            run_role(folder, "show.yml", inventory)
            cls.nodes = {node_name: json.loads((folder / f"{node_name}.json").read_text(encoding="utf-8")) for node_name in NODES}

    def assert_rules(self, name, first, last):
        self.assertEqual(self.nodes[name]["first_rules"], first)
        self.assertEqual(self.nodes[name]["last_rules"], last)

    def test_a_rented_node_closes_the_ports_that_proxmox_opens_to_the_neighbours(self):
        self.assert_rules("rented", [TAILNET, *drop("vmbr0")], ALWAYS)
        self.assertTrue(self.nodes["rented"]["may_change"])
        self.assertFalse(self.nodes["rented"]["has_policy"])

    def test_guests_on_a_private_bridge_reach_the_node(self):
        self.assert_rules("nat", [TAILNET, *drop("vmbr0")], [*ALWAYS, accept(iface="vmbr1")])

    def test_a_node_at_home_lets_ssh_in_from_the_home_network(self):
        self.assert_rules("home", [TAILNET],
                          [*ALWAYS, accept(source="192.168.1.0/24", proto="tcp", dport="22,5822"), accept(iface="vmbr1")])

    def test_ipv6_alone_is_public_too(self):
        self.assert_rules("ipv6_only", [TAILNET, *drop("vmbr0")], ALWAYS)
        self.assert_rules("ipv6_elsewhere", [TAILNET, *drop("eno2"), *drop("vmbr0")], ALWAYS)

    def test_only_interfaces_that_guests_alone_are_on_are_internal(self):
        shown = self.nodes["many_interfaces"]
        self.assertEqual(shown["internal"], ["aware", "aware.10", "docker0", "guarded", "routed", "tagged"])
        self.assertEqual(shown["closed_interfaces"], [
            "backup", "br-0a1b2c3d4e5f", "office", "ovsguests", "second", "storage", "vmbr0.30", "wg0", "zone"])
        self.assertEqual(shown["public"], ["routed", "second", "vmbr0"])

    def test_the_rules_of_an_earlier_version_are_replaced(self):
        shown = self.nodes["old_rules"]
        self.assertTrue(shown["may_change"])
        self.assertFalse(shown["has_policy"])
        self.assertEqual(shown["missing_first"], shown["first_rules"])
        self.assertEqual(shown["missing_last"], [*ALWAYS, accept(iface="vmbr1")])

    def test_rules_in_another_place_are_made_again(self):
        shown = self.nodes["moved"]
        self.assertEqual(shown["missing_first"], shown["first_rules"])
        self.assertEqual(shown["missing_last"], shown["last_rules"])

    def test_a_rule_of_the_owner_in_its_place_changes_nothing(self):
        shown = self.nodes["owner_on_datacenter"]
        self.assertEqual([shown["missing_first"], shown["missing_last"], shown["stale"]], [[], [], []])

    def test_a_second_run_finds_nothing_to_do(self):
        shown = self.nodes["done"]
        self.assertEqual([shown["missing_first"], shown["missing_last"], shown["stale"]], [[], [], []])
        self.assertTrue(shown["has_policy"])

    def test_the_rules_of_the_owner_are_never_removed(self):
        shown = self.nodes["owner_rules"]
        self.assertEqual({rule["list"] for rule in shown["stale"]}, {"node"})
        self.assertNotIn(0, [rule["pos"] for rule in shown["stale"]])
        self.assertEqual(len(shown["owner_rules"]), 3)

    def test_a_rule_that_is_switched_off_is_made_again(self):
        shown = self.nodes["switched_off"]
        self.assertEqual(shown["missing_last"], shown["last_rules"])
        self.assertIn({"list": "cluster", "pos": 0}, shown["stale"])

    def test_the_firewall_of_somebody_else_is_left_alone(self):
        self.assertFalse(self.nodes["of_somebody_else"]["may_change"])
        self.assertFalse(self.nodes["waiting_guest"]["may_change"])
        self.assertEqual(self.nodes["waiting_guest"]["waking_guests"], ["104"])
        self.assertTrue(self.nodes["only_a_default"]["may_change"])
        self.assertFalse(self.nodes["nftables"]["may_change"])
        self.assertTrue(self.nodes["only_on_datacenter"]["may_change"])

    def test_the_owner_chooses_interfaces_and_ports(self):
        self.assert_rules("chosen", [TAILNET, *drop("vmbr0")], [
            *ALWAYS, accept(iface="vmbr2"), accept(proto="tcp", dport="443"), accept(proto="udp", dport="61000:62000")])
        self.assert_rules("none_chosen", [TAILNET, *drop("vmbr0")], ALWAYS)

    def test_a_public_home_network_is_refused(self):
        self.assertEqual(self.nodes["wrong_network"]["setting_problems"],
                         ["fleet_home_network: 1.1.1.0/24 is not a private IPv4 network"])
        self.assertEqual(self.nodes["home"]["setting_problems"], [])

    def test_ports_that_are_closed_or_written_wrongly_are_refused(self):
        self.assertEqual(self.nodes["chosen"]["setting_problems"], [])
        self.assertEqual(self.nodes["wrong_ports"]["setting_problems"], [
            "8006/tcp includes 8006, which this role closes",
            "1:65535/udp includes 111, which this role closes",
            "443 is not written like 443/tcp or 60000:61000/udp",
            "9:8/tcp is not a range of ports",
            "70000/tcp is not a range of ports",
            "25 is not written like 443/tcp or 60000:61000/udp",
        ])


class Skips(unittest.TestCase):
    """Runs the first tasks. On these nodes they stop before anything of Proxmox is asked."""

    def run_start(self, **variables):
        with tempfile.TemporaryDirectory() as name:
            folder = pathlib.Path(name)
            membership = folder / "corosync.conf"
            membership.touch()
            return run_role(folder, "main.yml", {"atlas": {**node(RENTED), **variables}},
                            {"proxmox_firewall_cluster_file": str(membership)})

    def test_a_node_of_a_cluster_is_left_alone(self):
        output = self.run_start()
        self.assertIn("Skipped: this node is part of a cluster", output)
        self.assertRegex(output, r"changed=0 +unreachable=0 +failed=0")

    def test_a_node_at_home_without_a_known_network_is_left_alone(self):
        output = self.run_start(fleet_hosting="home")
        self.assertIn("Skipped: this node is at home", output)
        self.assertRegex(output, r"changed=0 +unreachable=0 +failed=0")


if __name__ == "__main__":
    unittest.main()
