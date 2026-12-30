"""Tests for the parts of fleet-audit that read text. Run: python3 -m unittest discover bootstrap/roles/audit/tests

The samples were recorded on fresh machines after setup, with the addresses replaced by example ones.
"""

import base64
import contextlib
import importlib.machinery
import importlib.util
import io
import json
import os
import pathlib
import socket
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

TESTS = pathlib.Path(__file__).parent
SAMPLES = sorted((TESTS / "samples").iterdir())

sys.dont_write_bytecode = True
loader = importlib.machinery.SourceFileLoader("fleet_audit", str(TESTS.parent / "files" / "fleet-audit"))
audit = importlib.util.module_from_spec(importlib.util.spec_from_loader("fleet_audit", loader))
loader.exec_module(audit)

EXAMPLE_KEY_BLOB = b"\0\0\0\x0bssh-ed25519\0\0\0\x20" + b"\x07" * 32
EXAMPLE_KEY = "ssh-ed25519 " + base64.b64encode(EXAMPLE_KEY_BLOB).decode()


class RecordedSamples(unittest.TestCase):
    """The same expectations hold on every supported system."""

    def for_each_sample(self, name, check):
        for folder in SAMPLES:
            with self.subTest(system=folder.name):
                check((folder / name).read_text())

    def test_all_supported_systems_have_samples(self):
        self.assertEqual([folder.name for folder in SAMPLES], ["debian-13", "ubuntu-24.04", "ubuntu-26.04"])

    def test_ssh_settings(self):
        def check(text):
            settings = audit.parse_ssh_settings(text)
            self.assertEqual(sorted(settings["port"]), [22, 5822])
            self.assertEqual(settings["permitrootlogin"], "no")
            self.assertEqual(settings["passwordauthentication"], "no")
            self.assertEqual(settings["kbdinteractiveauthentication"], "no")
            self.assertEqual(settings["authorizedkeysfile"], [".ssh/authorized_keys", ".ssh/authorized_keys2"])
            self.assertEqual(settings["allowusers"], [])

        self.for_each_sample("sshd-T.txt", check)

    def test_listening_sockets(self):
        def check(text):
            sockets = audit.parse_listening(text)
            self.assertEqual(len(sockets), len(text.splitlines()))
            ssh_ports = {
                entry["port"] for entry in sockets if any(name == "sshd" for name, _ in entry["processes"])
            }
            self.assertEqual(ssh_ports, {22, 5822})
            tailnet = [entry for entry in sockets if entry["address"] == "100.64.0.10"]
            self.assertTrue(tailnet)
            self.assertEqual({entry["interface"] for entry in tailnet}, {"tailscale0"})

        self.for_each_sample("ss.txt", check)

    def test_addresses(self):
        def check(text):
            addresses = audit.select_reported_addresses(audit.parse_addresses(text))
            scopes = {(address["interface"], address["address"]): address["scope"] for address in addresses}
            self.assertEqual(scopes, {
                # Example addresses are reserved. A real one in their place is "public", see ClassifyAddress.
                ("eth0", "192.0.2.10"): "reserved",
                ("eth0", "2001:db8::10"): "reserved",
                ("eth0", "10.10.0.5"): "private",
                ("eth1", "10.20.0.2"): "private",
                ("tailscale0", "100.64.0.10"): "tailnet",
                ("tailscale0", "fd7a:115c:a1e0::10"): "tailnet",
            })

        self.for_each_sample("ip-address.json", check)

    def test_loaded_firewall(self):
        def check(text):
            policies, rules = audit.parse_iptables_save(text)
            loaded = audit.describe_loaded_ufw("ipv4", policies, rules)
            self.assertTrue(loaded["active"])
            self.assertEqual(loaded["policies"], {"input": "DROP", "forward": "DROP", "output": "ACCEPT"})
            self.assertIn("-A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT", loaded["rules"])
            self.assertNotIn("-A PREROUTING -j DOCKER", rules["filter"])
            self.assertEqual(audit.select_foreign_rules(rules), [])
            docker = audit.describe_docker_rules("", rules)
            self.assertEqual(len(docker["loaded"]), 12)
            self.assertTrue(docker["used_by_docker"])
            # Recorded with the rules of an older version.
            self.assertFalse(docker["tailnet_rules_come_first"])

        self.for_each_sample("iptables-save.txt", check)

    def test_ufw_rules(self):
        def check(text):
            rules = audit.parse_ufw_rules(text, "ipv4")
            self.assertEqual(
                [(rule["action"], rule["to_port"], rule["interface_in"], rule["comment"]) for rule in rules],
                [
                    ("allow", "any", "tailscale0", "fleet"),
                    ("allow", "22", None, "fleet"),
                    ("allow", "5822", None, "fleet"),
                    ("limit", "8443", None, "mail: guest"),
                ],
            )

        self.for_each_sample("user.rules", check)


class ClassifyAddress(unittest.TestCase):
    def test_scopes(self):
        # The public ones belong to a well-known name server.
        for address, interface, scope in [
            ("1.1.1.1", "eth0", "public"),
            ("2606:4700:4700::1111", "eth0", "public"),
            ("::ffff:1.1.1.1", "eth0", "public"),
            ("10.10.0.5", "eth0", "private"),
            ("172.31.255.1", "eth0", "private"),
            ("172.32.0.1", "eth0", "public"),
            ("192.168.1.10", "eth0", "private"),
            ("fd00::1", "eth0", "private"),
            ("100.64.0.10", "tailscale0", "tailnet"),
            ("100.64.0.10", "eth0", "private"),
            ("100.128.0.1", "tailscale0", "public"),
            ("fd7a:115c:a1e0::10", "tailscale0", "tailnet"),
            ("fd7a:115c:a1e1::10", "tailscale0", "private"),
            ("172.17.0.1", "docker0", "docker"),
            ("172.18.0.1", "br-0123456789ab", "docker"),
            ("172.18.0.1", "br-lan", "private"),
            ("127.0.0.53%lo", None, "loopback"),
            ("::1", None, "loopback"),
            ("169.254.1.1", "eth0", "link_local"),
            ("fe80::1", "eth0", "link_local"),
            ("0.0.0.0", None, "any"),
            ("::", None, "any"),
            ("192.0.2.10", "eth0", "reserved"),
        ]:
            with self.subTest(address=address, interface=interface):
                self.assertEqual(audit.classify_address(address, interface), scope)

    def test_temporary_and_docker_addresses_are_left_out(self):
        addresses = audit.parse_addresses(json.dumps([
            {"ifname": "eth0", "addr_info": [
                {"family": "inet6", "local": "2001:db8::1", "prefixlen": 64},
                {"family": "inet6", "local": "2001:db8::2", "prefixlen": 64, "temporary": True},
            ]},
            {"ifname": "docker0", "addr_info": [{"family": "inet", "local": "172.17.0.1", "prefixlen": 16}]},
            {},
        ]))
        self.assertEqual(
            [address["address"] for address in audit.select_reported_addresses(addresses)], ["2001:db8::1"]
        )


class HideSecrets(unittest.TestCase):
    def test_secrets_are_hidden(self):
        for text in [
            "/bin/app --token hunter2",
            "/bin/app --db-password=hunter2 --port 80",
            "/bin/app --password 'hunter2 hunter2'",
            "API_TOKEN=hunter2 /bin/app",
            'SECRET_KEY="hunter2"',
            "KEY=hunter2",
            "curl -H 'X-Api-Key: hunter2' https://example.dev",
            "curl -H 'Authorization: Bearer hunter2' https://example.dev",
            "curl -u alex:hunter2 https://example.dev",
            r"curl -u alex\:hunter2 http\://example.dev",
            "https://alex:hunter2@example.dev/",
            r"http\://alex:hunter2@example.dev/",
            r"/bin/app --password\=hunter2",
            r"/bin/app PASSWORD\=hunter2",
            r"/bin/app --password hun\,hunter2",
            r"curl -H Authorization\: token hunter2",
            "curl --user alex:hunter2 https://example.dev",
            "https://alex:hunter2@hunter2@example.dev/",
            "https://example.dev/?access_token=hunter2&x=1",
            "mysql -phunter2 fleet",
            "mysql -u root -p hunter2",
            "sshpass -phunter2 ssh host",
            "tskey-auth-hunter2hunter2",
            "ghp_hunter2hunter2hunter2",
            "x -----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\nhunter2",
            "run hunter2hunter2HUNTER2hunter2",
            "run 0123456789abcdef0123456789hunter2abcdef".replace("hunter2", "abcdef"),
        ]:
            with self.subTest(text=text):
                hidden = audit.hide_secrets(text)
                self.assertNotIn("hunter2", hidden)
                self.assertIn(audit.HIDDEN, hidden)

    def test_long_text_is_cut_and_stays_fast(self):
        started = time.monotonic()
        for text in ("a" * 500_000, "pass" * 100_000):
            self.assertTrue(audit.hide_secrets(text).endswith(audit.CUT))
        self.assertLess(time.monotonic() - started, 2)

    def test_ordinary_text_stays(self):
        for text in [
            "alex ALL=(ALL:ALL) NOPASSWD: ALL",
            "alex ALL=(root) PASSWD: /usr/bin/apt",
            "%sudo ALL=(ALL:ALL) ALL",
            "PasswordAuthentication yes",
            "PubkeyAuthentication no",
            "Defaults passwd_tries=3, env_reset",
            "alex@laptop",
            "mail: guest",
            "/usr/bin/ssh -p 5822 atlas",
            "/usr/lib/x86_64-linux-gnu/app --config /etc/app/settings.yml",
            "-A INPUT -p tcp -m tcp --dport 443 -j ACCEPT",
            "systemd-timesyncd-extra-long-name-2.service",
        ]:
            with self.subTest(text=text):
                self.assertEqual(audit.hide_secrets(text), text)


class AuthorizedKeys(unittest.TestCase):
    def test_fingerprint_comment_and_options(self):
        keys, invalid_lines = audit.parse_authorized_keys(
            f"# comment\n\n{EXAMPLE_KEY} alex@laptop\n"
            f'from="192.0.2.0/24",command="run --token hunter2, now",environment="A=hunter2",restrict {EXAMPLE_KEY}\n'
        )
        self.assertEqual(invalid_lines, [])
        self.assertEqual(keys[0]["comment"], "alex@laptop")
        # From: ssh-keygen -lf
        self.assertEqual(keys[0]["fingerprint"], "SHA256:gNSIRW+2Iyiuvsdp/bgjy38bvWHw6wQm3tuoXrl3WjQ")
        self.assertEqual(keys[1]["comment"], "")
        self.assertEqual(len(keys[1]["options"]), 4)
        self.assertEqual(keys[1]["options"][0], 'from="192.0.2.0/24"')
        self.assertNotIn("hunter2", json.dumps(keys))

    def test_other_lines_are_only_counted(self):
        text = "-----BEGIN OPENSSH PRIVATE KEY-----\nhunter2\nssh-ed25519 aHVudGVyMg== x\nssh-ed25519 a x\n"
        self.assertEqual(audit.parse_authorized_keys(text), ([], [1, 2, 3, 4]))

    def test_places(self):
        account = {"name": "alex", "home": "/home/alex", "user_id": 1000}
        self.assertEqual(
            audit.list_key_files(["none", ".ssh/a", "%h/.ssh/a", "/etc/keys/%u-%U-%%"], account),
            ["/home/alex/.ssh/a", "/etc/keys/alex-1000-%"],
        )


class Firewall(unittest.TestCase):
    def test_ufw_is_off_after_disable(self):
        # "ufw disable" leaves this jump behind.
        policies, rules = audit.parse_iptables_save("*filter\n:INPUT ACCEPT [0:0]\n-A INPUT -j ufw-before-input\n")
        loaded = audit.describe_loaded_ufw("ipv4", policies, rules)
        self.assertFalse(loaded["active"])
        self.assertEqual(loaded["policies"]["input"], "ACCEPT")

    def test_foreign_rules_are_found(self):
        known = {
            "filter": [
                "-A INPUT -j ufw-before-input", "-A FORWARD -j DOCKER-USER", "-A DOCKER-USER -j RETURN",
                "-A DOCKER-USER -m comment --comment fleet -j DROP", "-A ts-input -j ACCEPT",
                "-A FORWARD -i docker0 -o docker0 -j ACCEPT",
                "-A FORWARD -o br-0123456789ab -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT",
            ],
            "nat": [
                "-A PREROUTING -m addrtype --dst-type LOCAL -j DOCKER",
                "-A POSTROUTING -s 172.17.0.0/16 ! -o docker0 -j MASQUERADE",
            ],
            "raw": ["-A PREROUTING -d 172.17.0.2/32 ! -i docker0 -j DROP"],
            "mangle": ["-A FORWARD -j fleet-tailnet", "-A fleet-tailnet -o tailscale0 -m comment --comment fleet -j DROP"],
        }
        foreign = [
            ("filter", "-A INPUT -p tcp -m tcp --dport 9100 -j ACCEPT"),
            ("filter", '-A INPUT -m comment --comment " -j ts-" -j ACCEPT'),
            ("filter", "-A DOCKER-USER -m comment --comment fleet-not -j ACCEPT"),
            ("filter", "-A FORWARD -o docker0 -j ACCEPT"),
            ("nat", "-A PREROUTING -p tcp -m tcp --dport 2222 -j REDIRECT --to-ports 22"),
            ("mangle", "-A fleet-tailnet -j ACCEPT"),
        ]
        rules = {table: list(entries) for table, entries in known.items()}
        for table, rule in foreign:
            rules[table].append(rule)
        self.assertEqual([(entry["table"], entry["rule"]) for entry in audit.select_foreign_rules(rules)], foreign)

    def find_openings(self, *rules, policy="DROP", ports=(5822,)):
        chains = "".join(f":{chain} - [0:0]\n" for chain in ("ufw-before-input", "ufw-user-input", "ufw-user-limit-accept", "mine"))
        text = f"*filter\n:INPUT {policy} [0:0]\n{chains}" + "".join(f"-A {rule}\n" for rule in rules)
        policies, by_table = audit.parse_iptables_save(text)
        return audit.find_ssh_openings(policies, by_table["filter"], ports)

    def test_openings_for_ssh_are_found_whoever_wrote_them(self):
        jumps = ["INPUT -j ufw-before-input", "ufw-before-input -j ufw-user-input"]
        for rule, source in (
            ("ufw-before-input -i eth0 -p tcp -m tcp --dport 5822 -j ACCEPT", None),
            ("INPUT -i eth0 -p tcp -m tcp --dport 5822 -j ACCEPT", None),
            ("ufw-user-input -s 203.0.113.0/24 -p tcp -m multiport --dports 80,5000:6000 -j ACCEPT", "203.0.113.0/24"),
            ("ufw-user-input -p tcp -m tcp ! --dport 80 -j ACCEPT", None),
            ("ufw-user-input ! -i tailscale0 -j ACCEPT", None),
            ("ufw-user-input ! -s 203.0.113.0/24 -j ACCEPT", None),
            ("ufw-user-input ! -p udp -j ACCEPT", None),
            ("ufw-user-input -m comment --comment -i -j ACCEPT", None),
            ("ufw-user-input -m recent --set --name DEFAULT --rsource -j ACCEPT", None),
            ("ufw-user-input -p tcp -m conntrack --ctstate NEW,ESTABLISHED -j ACCEPT", None),
            ("ufw-user-input -m conntrack --ctstate RELATED,ESTABLISHED,DNAT -j ACCEPT", None),
            ("ufw-user-input -m conntrack --ctstate UNTRACKED -j ACCEPT", None),
            ("ufw-user-input -m conntrack ! --ctstate INVALID -j ACCEPT", None),
            ("ufw-user-input -p tcp -m tcp --dport 5822 -j NFQUEUE --queue-num 1", None),
        ):
            with self.subTest(rule):
                self.assertEqual(self.find_openings(*jumps, rule), [{"rule": f"-A {rule}", "source": source, "ports": [5822]}])

    def test_openings_name_the_rule_that_leads_to_them(self):
        limit = ["INPUT -j ufw-user-input", "ufw-user-input -s 203.0.113.4/32 -p tcp -m tcp --dport 22 -j ufw-user-limit-accept",
                 "ufw-user-limit-accept -j ACCEPT"]
        self.assertEqual(self.find_openings(*limit), [])
        self.assertEqual(self.find_openings(*limit, ports=[22, 5822]), [{
            "rule": f"-A {limit[1]}, then -A {limit[2]}", "source": "203.0.113.4/32", "ports": [22],
        }])
        self.assertEqual(self.find_openings("mine -j ACCEPT"), [])
        self.assertEqual(self.find_openings(policy="ACCEPT", ports=[22, 5822])[0]["ports"], [22, 5822])
        self.assertEqual(audit.find_ssh_openings({}, [], [22])[0]["rule"], "-P INPUT ACCEPT")

    def test_every_ssh_server_behind_a_socket_unit_is_found(self):
        sockets = (
            "Listen=0.0.0.0:22 (Stream)\nListen=[::]:22 (Stream)\nId=ssh.socket\n\n"
            "Listen=[::]:2322 (Stream)\nId=mine.socket\n\nListen=[::]:9090 (Stream)\nId=cockpit.socket\n\n"
            "Listen=/run/dbus/system_bus_socket (Stream)\nId=dbus.socket\n"
        )
        services = {"mine@.service": "ExecStart=-/usr/sbin/sshd -i\n", "cockpit.service": "ExecStart=/usr/lib/cockpit/cockpit-tls\n"}
        found = audit.find_ssh_socket_ports(sockets, lambda names: "".join(services.get(name, "") for name in names))
        self.assertEqual(found, {22, 2322})

    def test_rule_without_a_target_is_not_understood(self):
        with self.assertRaises(audit.Unknown):
            self.find_openings("INPUT -i eth0 -p tcp")
        self.assertEqual(self.find_openings("INPUT -i lo -p tcp", "INPUT -p udp"), [])

    def test_rule_that_only_takes_notes_is_no_opening(self):
        limit = "INPUT -s 192.168.1.0/24 -p tcp -m tcp --dport 5822 -m conntrack --ctstate NEW -m recent"
        self.assertEqual(self.find_openings(f"{limit} --set --name DEFAULT --mask 255.255.255.255 --rsource"), [])

    def test_what_cannot_let_a_stranger_in_is_no_opening(self):
        self.assertEqual(self.find_openings(
            "INPUT -j ufw-before-input",
            "ufw-before-input -i lo -j ACCEPT",
            "ufw-before-input -i tailscale0 -j ACCEPT",
            "ufw-before-input -i br-0123456789ab -j ACCEPT",
            "ufw-before-input -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT",
            "ufw-before-input -p udp -m udp --dport 5822 -j ACCEPT",
            "ufw-before-input -p ipv6-icmp -j ACCEPT",
            "ufw-before-input ! -p tcp -j ACCEPT",
            "ufw-before-input -p tcp -m tcp --dport 443 -j ACCEPT",
            "ufw-before-input -p tcp -m tcp ! --dport 5822 -j ACCEPT",
            "ufw-before-input -p tcp -m tcp --dport 5822 -j DROP",
        ), [])

    # What the packages of UFW bring, as far as it matters here.
    UFW_FILES = {
        "/etc/ufw/before6.rules": "*filter\n:ufw6-before-input - [0:0]\n-A ufw6-before-input -i lo -j ACCEPT\n"
        "-A ufw6-before-input -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT\n-A ufw6-before-input -p icmpv6 --icmpv6-type echo-request -j ACCEPT\nCOMMIT\n",
        "/etc/ufw/after6.rules": "*filter\n:ufw6-after-input - [0:0]\n-A ufw6-after-input -p udp --dport 137 -j ufw6-skip-to-policy-input\nCOMMIT\n",
        "/etc/ufw/user6.rules": "*filter\n:ufw6-user-input - [0:0]\n### tuple ### allow any any ::/0 any ::/0 in_tailscale0 comment=666c656574\n"
        "-A ufw6-user-input -i tailscale0 -j ACCEPT\nCOMMIT\n",
    }
    UFW_DEFAULTS = {"IPV6": "yes", "DEFAULT_INPUT_POLICY": "DROP"}

    def find_saved(self, change=None, loaded=(), defaults=None, ports=(5822,)):
        files = dict(self.UFW_FILES)
        for path, line in (change or {}).items():
            files[path] = files[path].replace("COMMIT", f"{line}\nCOMMIT")
        return audit.find_saved_openings(audit.compose_ufw("ipv6", files, {**self.UFW_DEFAULTS, **(defaults or {})}), loaded, ports)

    def test_rules_that_only_the_next_start_loads_are_openings(self):
        self.assertEqual(self.find_saved(), [])
        for path, line, shown in (
            ("before6", "-A ufw6-before-input -i eth0 -p tcp --dport 5822 -j ACCEPT", None),
            ("after6", "-A ufw6-after-input -p tcp --dport 5822 -j ACCEPT", None),
            ("user6", "-A ufw6-user-input -p tcp --dport 5822 -j ACCEPT", None),
            ("before6", "-A INPUT -p tcp --dport 5822 -j ACCEPT", None),
            ("before6", "  -I ufw6-before-input 1 -p tcp --dport 5822 -j ACCEPT", "-A ufw6-before-input -p tcp --dport 5822 -j ACCEPT"),
        ):
            with self.subTest(line):
                found = self.find_saved({f"/etc/ufw/{path}.rules": line})
                self.assertEqual([opening["rule"] for opening in found], [f"{shown or line} (in /etc/ufw/{path}.rules, loaded at the next start)"])

    def test_saved_rule_that_is_loaded_is_named_once(self):
        line = "-A ufw6-before-input -s 2001:db8::1 -p tcp --dport 5822 -j ACCEPT"
        loaded = ["-A ufw6-before-input -s 2001:db8::1/128 -p tcp -m tcp --dport 5822 -m comment --comment mine -j ACCEPT"]
        self.assertEqual(len(self.find_saved({"/etc/ufw/before6.rules": line})), 1)
        self.assertEqual(self.find_saved({"/etc/ufw/before6.rules": line}, loaded), [])

    def test_saved_default_that_lets_everything_in_is_an_opening(self):
        found = self.find_saved(defaults={"DEFAULT_INPUT_POLICY": "ACCEPT"})
        self.assertEqual([opening["rule"] for opening in found], ["-P INPUT ACCEPT (in /etc/default/ufw, loaded at the next start)"])
        self.assertEqual(self.find_saved({"/etc/ufw/before6.rules": "-A INPUT -j ACCEPT"}, defaults={"IPV6": "no"}), [])

    def find_boot_ports(self, name, text, services=None, addresses=None, variables=None):
        asked = []

        def read_addresses(options):
            asked.append(options)
            return addresses or ["0.0.0.0:22", "[::]:22"]

        ports = audit.find_boot_ports(
            name, text, lambda names: "".join((services or {}).get(one, "") for one in names), read_addresses, lambda _: variables or {},
        )
        return ports, asked

    def test_ssh_servers_that_start_with_the_machine_are_found(self):
        second = "[Service]\nExecStart=/usr/sbin/sshd -D -f /etc/ssh/second.conf -oPort=2222 $SSHD_OPTS\n"
        ports, asked = self.find_boot_ports("second.service", second, addresses=["0.0.0.0:2222"], variables={"SSHD_OPTS": "-p 2223"})
        self.assertEqual((ports, asked), ({2222}, [["-f", "/etc/ssh/second.conf", "-o", "Port=2222", "-p", "2223"]]))
        self.assertEqual(self.find_boot_ports("own.service", "ExecStart=/usr/sbin/sshd -D\n", addresses=["127.0.0.1:2222"])[0], set())
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -F -p 2200 -p [::]:2201\n")[0], {2200, 2201})
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -F\n")[0], {22})
        self.assertEqual(self.find_boot_ports("nginx.service", "ExecStart=/usr/sbin/nginx -g 'daemon off;'\n"), (set(), []))

    def test_sockets_that_start_an_ssh_server_are_found(self):
        text = "[Socket]\nListenStream=22\nAccept=no\n[Socket]\nListenStream=\nListenStream=0.0.0.0:5822\nListenStream=[::]:5822\n"
        self.assertEqual(self.find_boot_ports("ssh.socket", text)[0], {5822})
        self.assertEqual(self.find_boot_ports("ssh.socket", "ListenStream=*:22\nListenStream=vsock::23\nListenStream=/run/ssh\nListenStream=127.0.0.1:24\n")[0], {22})
        mine = {"mine@.service": "ExecStart=-/usr/sbin/sshd -i\n"}
        self.assertEqual(self.find_boot_ports("mine.socket", "ListenStream=2322\n", mine)[0], {2322})
        self.assertEqual(self.find_boot_ports("cockpit.socket", "ListenStream=9090\n", {"cockpit.service": "ExecStart=/usr/lib/cockpit-tls\n"})[0], set())

    def test_ssh_servers_behind_a_shell_and_variables_are_found(self):
        shell = "ExecStart=/bin/sh -c 'exec /usr/sbin/sshd -D -p 2323'\n"
        self.assertEqual(self.find_boot_ports("shell.service", shell)[1], [["-p", "2323"]])
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -p $PORT\n", variables={"PORT": "2200"})[0], {2200})
        self.assertEqual(self.find_boot_ports("dropbear.service", "ExecStart=/usr/sbin/dropbear -p 127.0.0.1:2200\n")[0], set())
        self.assertEqual(self.find_boot_ports("keys.service", "ExecStart=/usr/sbin/sshd-keygen\n"), (set(), []))
        with tempfile.NamedTemporaryFile("w") as file:
            file.write("OPTS=-p2324\n")
            file.flush()
            text = f'Environment="FIRST=a b" OPTS=-p1\nEnvironmentFile=-{file.name}\nEnvironmentFile=-/nowhere\n'
            self.assertEqual(audit.read_unit_variables(text), {"FIRST": "a b", "OPTS": "-p2324"})

    def test_settings_of_other_programs_are_not_read(self):
        def fail(_):
            raise ValueError
        self.assertEqual(audit.find_boot_ports("web.service", "ExecStart=/usr/bin/web\nEnvironment=MSG=it's\n", None, None, fail), set())

    def test_other_spellings_in_a_file_of_ufw(self):
        text = "*filter\n[0:0] -A ufw-before-input --protocol tcp --destination-port ssh --jump ACCEPT\n-A ufw-before-input --protocol udp --dport 22 -j ACCEPT\nCOMMIT\n"
        rules = audit.parse_saved_rules(text)[1]["filter"]
        self.assertEqual([audit.can_let_in(audit.read_rule_options(rule), 22) for rule in rules], [True, False])
        self.assertFalse(audit.can_let_in(audit.read_rule_options(rules[0]), 5822))

    def test_openings_of_a_real_machine(self):
        for folder in SAMPLES:
            policies, rules = audit.parse_iptables_save((folder / "iptables-save.txt").read_text())
            with self.subTest(folder.name):
                # The samples leave out the rules of ufw-before-input, of which the last one leads to those of the owner.
                loaded = [*rules["filter"], "-A ufw-before-input -j ufw-user-input"]
                found = audit.find_ssh_openings(policies, loaded, [22, 5822, 8080])
                self.assertEqual([opening["ports"] for opening in found], [[22], [5822]])

    def test_rules_for_the_tailnet_must_come_first(self):
        text = "*mangle\n:FORWARD ACCEPT [0:0]\n:fleet-tailnet - [0:0]\n%s-A FORWARD -j fleet-tailnet\n"
        text += "-A fleet-tailnet -o tailscale0 -m comment --comment fleet -j DROP\nCOMMIT\n"
        for before, expected in (("", True), ("-A FORWARD -o tailscale0 -j ACCEPT\n", False)):
            docker = audit.describe_docker_rules(text % before, audit.parse_iptables_save(text % before)[1])
            self.assertEqual(docker["tailnet_rules_come_first"], expected)
            self.assertEqual((len(docker["in_file"]), len(docker["loaded"])), (1, 1))
        whole = text % ""
        emptied = "".join(line for line in whole.splitlines(True) if not line.startswith("-A fleet-tailnet "))
        for file_text, loaded_text in ((whole, emptied), (emptied, whole), (emptied, emptied)):
            docker = audit.describe_docker_rules(file_text, audit.parse_iptables_save(loaded_text)[1])
            self.assertFalse(docker["tailnet_rules_come_first"])

    def test_foreign_tables_are_found(self):
        output = "table ip filter\ntable ip6 nat\ntable inet f2b-table\ntable inet filter\ntable inet firewalld\n"
        self.assertEqual(audit.list_foreign_tables(output), ["inet filter", "inet firewalld"])

    def test_unusual_ufw_rules(self):
        rules = audit.parse_ufw_rules(
            "### tuple ### route:allow_log tcp 80 192.0.2.1 any 0.0.0.0/0 in_eth0!out_eth1\n"
            "### tuple ### deny any any 0.0.0.0/0 any 0.0.0.0/0 out_eth0\n"
            "### tuple ### allow tcp 80,443 0.0.0.0/0 any 0.0.0.0/0 Nginx%20Full - in\n",
            "ipv4",
        )
        self.assertEqual((rules[0]["direction"], rules[0]["action"], rules[0]["log"]), ("routed", "allow", "log"))
        self.assertEqual((rules[0]["interface_in"], rules[0]["interface_out"]), ("eth0", "eth1"))
        self.assertEqual((rules[1]["direction"], rules[1]["interface_out"]), ("out", "eth0"))
        self.assertEqual((rules[2]["to_application"], rules[2]["from_application"]), ("Nginx Full", None))
        self.assertEqual(rules[2]["comment"], "")

    def test_settings(self):
        settings = audit.describe_ufw_settings(
            audit.parse_shell_settings("# UFW\nENABLED=yes\nLOGLEVEL=low\n"),
            audit.parse_shell_settings('IPV6=yes\nDEFAULT_INPUT_POLICY="DROP"\nDEFAULT_OUTPUT_POLICY="ACCEPT"\n'),
            {"starts_at_boot": False},
        )
        self.assertFalse(settings["starts_at_boot"])
        self.assertEqual(settings["default_policies"], {"incoming": "deny", "outgoing": "allow", "routed": None})


class Accounts(unittest.TestCase):
    def test_password_states_never_hold_the_hash(self):
        states = audit.parse_password_states("alex:$y$j9T$hash:1::::::\nroot:*:1::::::\nold:!$y$x:1::::::\nopen::1::::::\n")
        self.assertEqual(states, {"alex": "set", "root": "locked", "old": "locked", "open": "empty", "": "empty"})

    def test_password_outside_the_shadow_file(self):
        states = audit.merge_password_states("root::0:0::/:\nalex:x:1:1::/:\nmia:x:2:2::/:\n", "root:*:1\nalex:$y$h:1\n")
        self.assertEqual((states["root"], states["alex"], states["mia"]), ("empty", "set", "missing"))

    def test_unusual_account_lines(self):
        accounts, invalid_lines = audit.parse_accounts("evil:x:0:0::/root\n\n+::::::\nx\n")
        self.assertEqual([(account["name"], account["user_id"]) for account in accounts], [("evil", 0)])
        self.assertEqual(invalid_lines, [3, 4])

    def test_groups_named_in_sudo_rules(self):
        rules, _ = audit.parse_sudo_rules("%ops ALL=(ALL) ALL\n%#50 ALL=(ALL) ALL\nDefaults exempt_group=night\n")
        groups = audit.list_admin_groups(
            "ops:x:40:alex\nstaff:x:50:mia\nnight:x:60:zoe\nother:x:70:\n", [], audit.find_sudo_groups(rules)
        )
        self.assertEqual(groups, {"ops": ["alex"], "staff": ["mia"], "night": ["zoe"]})

    def test_a_comment_does_not_continue(self):
        rules, _ = audit.parse_sudo_rules("# note \\\nbob ALL=(ALL) NOPASSWD: ALL\nmia ALL= \\\n  ALL")
        self.assertEqual([rule["text"] for rule in rules], ["bob ALL=(ALL) NOPASSWD: ALL", "mia ALL= ALL"])

    def test_group_members_include_the_main_group(self):
        accounts, _ = audit.parse_accounts("alex:x:1000:1000::/home/alex:\nmia:x:1001:27::/home/mia:/bin/bash\n")
        self.assertEqual(accounts[0]["shell"], "/bin/sh")
        self.assertEqual(
            audit.list_admin_groups("sudo:x:27:alex\nusers:x:100:mia\ndocker:x:999:\n", accounts, {"sudo", "docker"}),
            {"sudo": ["alex", "mia"], "docker": []},
        )

    def test_sudo_rules(self):
        rules, includes = audit.parse_sudo_rules(
            "# NOPASSWD in a comment\nDefaults env_reset\nDefaults:mia !authenticate\nUser_Alias OPS = alex, \\\n  mia\n"
            "OPS ALL=(ALL) NOPASSWD: ALL # note\n#1000 ALL=(ALL) ALL\n@includedir /etc/sudoers.d\n#include /etc/extra\n"
        )
        self.assertEqual([(rule["text"], rule["without_password"]) for rule in rules], [
            ("Defaults env_reset", False),
            ("Defaults:mia !authenticate", True),
            ("User_Alias OPS = alex, mia", False),
            ("OPS ALL=(ALL) NOPASSWD: ALL", True),
            ("#1000 ALL=(ALL) ALL", False),
        ])
        self.assertEqual(includes, [("includedir", "/etc/sudoers.d"), ("include", "/etc/extra")])


class Programs(unittest.TestCase):
    def test_socket_addresses(self):
        self.assertEqual(audit.split_socket_address("127.0.0.53%lo:53"), ("127.0.0.53", "lo", 53))
        self.assertEqual(audit.split_socket_address("[fe80::1]%eth0:546"), ("fe80::1", "eth0", 546))
        self.assertEqual(audit.split_socket_address("*:80"), ("*", None, 80))

    def test_program_names_with_spaces_and_shared_sockets(self):
        line = 'tcp LISTEN 0 128 *:80 *:* users:(("web (main)",pid=12,fd=3),("web (main)",pid=12,fd=4),("b",pid=13,fd=3))'
        self.assertEqual(audit.parse_listening(line)[0]["processes"], [("b", 13), ("web (main)", 12)])

    def test_owning_unit(self):
        container_id = "ab" * 32
        for text, unit in [
            ("0::/system.slice/ssh.service\n", "ssh.service"),
            ("0::/user.slice/user-1000.slice/session-12.scope\n", "login session"),
            (f"0::/system.slice/docker-{container_id}.scope\n", "container web"),
            (f"0::/system.slice/docker-{'cd' * 32}.scope\n", "container (name unknown)"),
            ("0::/system.slice/system-getty.slice/getty@tty1.service\n", "getty@tty1.service"),
            ("0::/init.scope\n", "init.scope"),
            ("0::/user.slice/user-1000.slice/user@1000.service/ssh.service\n", "login session"),
            ("0::/system.slice/web.service/ssh.service\n", "web.service"),
            ("0::/system.slice/web.service/\u2028\n", "web.service"),
            ("0::/\n", None),
        ]:
            self.assertEqual(audit.name_owning_unit(text, {container_id: "web"}), unit)

    def test_units(self):
        states = audit.parse_units(
            "LoadState=loaded\nActiveState=active\nUnitFileState=disabled\n\n"
            "LoadState=not-found\nActiveState=inactive\nUnitFileState=\n"
        )
        self.assertEqual((states[0]["running"], states[0]["starts_at_boot"], states[1]), (True, False, None))


class Containers(unittest.TestCase):
    def test_only_published_ports_and_stable_names(self):
        ports = audit.list_container_ports([
            {"Names": ["/web"], "Image": "nginx:1.29", "Ports": [
                {"IP": "0.0.0.0", "PrivatePort": 80, "PublicPort": 8088, "Type": "tcp"},
                {"PrivatePort": 443, "Type": "tcp"},
            ]},
            {"Names": ["/panel.1.x7k"], "Image": "panel:1", "Labels": {"com.docker.swarm.service.name": "panel"},
             "Ports": [{"IP": "127.0.0.1", "PrivatePort": 3000, "PublicPort": 3000, "Type": "tcp"}]},
        ])
        self.assertEqual(
            [(port["container"], port["port"], port["scope"]) for port in ports],
            [("panel", 3000, "loopback"), ("web", 8088, "any")],
        )

    def test_service_ports(self):
        ports = audit.list_service_ports([
            {"Spec": {"Name": "panel", "TaskTemplate": {"ContainerSpec": {"Env": ["TOKEN=hunter2"]}}}, "Endpoint": {
                "Ports": [{"Protocol": "tcp", "TargetPort": 3000, "PublishedPort": 3000, "PublishMode": "host"}]}},
            {"Spec": {"Name": "database"}, "Endpoint": {}},
        ])
        self.assertEqual([(port["service"], port["port"], port["mode"]) for port in ports], [("panel", 3000, "host")])
        self.assertNotIn("hunter2", json.dumps(ports))


class Tailscale(unittest.TestCase):
    def test_connected_and_signed_out(self):
        status = {"BackendState": "Running", "Self": {
            "Online": True, "Tags": ["tag:server"], "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"],
            "KeyExpiry": "2027-01-01T00:00:00Z",
        }}
        described = audit.describe_tailscale(status)
        self.assertTrue(described["connected"])
        self.assertEqual(described["addresses"], {"ipv4": "100.64.0.10", "ipv6": "fd7a:115c:a1e0::10"})
        self.assertEqual(described["key_expires_at"], "2027-01-01T00:00:00Z")
        signed_out = audit.describe_tailscale({"BackendState": "NeedsLogin", "AuthURL": "https://hunter2", "Self": None})
        self.assertFalse(signed_out["connected"])
        self.assertNotIn("hunter2", json.dumps(signed_out))


class Greetings(unittest.TestCase):
    def listen(self, *parts):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)

        def answer():
            connection, _ = server.accept()
            with connection:
                for part in parts:
                    connection.sendall(part)
                    time.sleep(0.05)

        threading.Thread(target=answer, daemon=True).start()
        return server.getsockname()[1]

    def test_ssh_server_is_known_by_its_greeting(self):
        self.assertTrue(audit.greets_as_ssh("0.0.0.0", self.listen(b"SS", b"H-2.0-Example")))
        self.assertFalse(audit.greets_as_ssh("127.0.0.1", self.listen(b"220 mail")))
        self.assertFalse(audit.greets_as_ssh("127.0.0.1", self.listen()))

    def test_silent_program_does_not_hold_up_the_audit(self):
        server = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(server.close)
        with mock.patch.object(audit, "GREETING_SECONDS", 0.2):
            self.assertFalse(audit.greets_as_ssh("*", server.getsockname()[1]))

    def test_only_ports_that_others_reach_are_asked(self):
        sockets = [
            {"protocol": protocol, "address": address, "interface": None, "port": port, "processes": []}
            for protocol, address, port in [
                ("tcp", "*", 443), ("tcp", "192.0.2.10", 8443), ("tcp", "127.0.0.1", 9000), ("udp", "*", 443), ("tcp", "0.0.0.0", 9100),
            ]
        ]
        asked = []
        with (
            mock.patch.object(audit, "read_all_addresses", return_value=[]),
            mock.patch.object(audit, "is_let_in", side_effect=lambda port: port != 9100),
            mock.patch.object(audit, "greets_as_ssh", side_effect=lambda address, port: asked.append(port) or port == 443),
        ):
            self.assertEqual([entry["port"] for entry in audit.find_greeting_sockets(sockets)], [443])
        self.assertEqual(sorted(asked), [443, 8443])


class Recovery(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = pathlib.Path(folder.name)

    def test_machine_that_was_never_locked_down(self):
        self.assertEqual(audit.read_undo(self.folder), {"armed": False, "saved_at": None, "last_run": None})
        self.assertEqual(
            audit.read_lockdown(self.folder / "fact", self.folder / "kept"),
            {"locked_down": False, "confirmed_at": None, "restore_goes_back_to": None},
        )

    def test_undo_counts_as_armed_only_with_a_complete_saved_state_and_its_timer(self):
        timer = self.folder / "timer"
        (self.folder / "saved").mkdir()
        self.assertFalse(audit.read_undo(self.folder, timer)["armed"])
        (self.folder / "begun").symlink_to(self.folder / "gone")
        self.assertTrue(audit.read_undo(self.folder, timer)["armed"])
        (self.folder / "begun").unlink()
        (self.folder / "saved/complete").write_text("2026-12-29T10:00:00Z\n")
        self.assertFalse(audit.read_undo(self.folder, timer)["armed"])
        timer.symlink_to(self.folder / "gone")
        (self.folder / "last-run.json").write_text('{"result":"restored","failures":0}\n')
        self.assertEqual(
            audit.read_undo(self.folder, timer),
            {"armed": True, "saved_at": "2026-12-29T10:00:00Z", "last_run": {"result": "restored", "failures": 0}},
        )

    def test_confirmed_lockdown(self):
        (self.folder / "complete").write_text("2026-12-29T10:00:00Z\n")
        fact = self.folder / "fact"
        fact.write_text('{"locked_down": true, "confirmed_at": "2026-12-29T10:05:00Z"}\n')
        self.assertEqual(
            audit.read_lockdown(fact, self.folder),
            {
                "locked_down": True,
                "confirmed_at": "2026-12-29T10:05:00Z",
                "restore_goes_back_to": "2026-12-29T10:00:00Z",
            },
        )

    def test_broken_mark_is_unknown_not_open(self):
        fact = self.folder / "fact"
        for content in ("", "[true]"):
            fact.write_text(content)
            result = audit.run_check(lambda: audit.read_lockdown(fact, self.folder))
            self.assertEqual(result["status"], "unknown")


class Checks(unittest.TestCase):
    def test_a_failed_check_is_unknown(self):
        def not_installed():
            raise audit.Unknown(audit.NOT_INSTALLED)

        def surprised():
            return {}["hunter2"]

        self.assertEqual(audit.run_check(not_installed), {"status": "unknown", "reason": "not installed"})
        result = audit.run_check(surprised)
        self.assertEqual((result["status"], result["reason"]), ("unknown", "unexpected output"))
        self.assertNotIn("hunter2", json.dumps(result))

    def test_missing_program_and_timeout(self):
        with self.assertRaises(audit.Unknown) as caught:
            audit.run_command(["fleet-no-such-program"])
        self.assertEqual(caught.exception.reason, audit.NOT_INSTALLED)
        with mock.patch.object(audit, "COMMAND_TIMEOUT_SECONDS", 0.1), self.assertRaises(audit.Unknown) as caught:
            audit.run_command(["sleep", "5"])
        self.assertEqual(caught.exception.reason, audit.TIMED_OUT)

    def test_unusual_key_files_do_not_block_or_hide_the_others(self):
        with tempfile.TemporaryDirectory() as folder:
            homes = [os.path.join(folder, name) for name in ("pipe", "folder", "device", "good")]
            places = [os.path.join(home, ".ssh", "authorized_keys") for home in homes]
            for place in places:
                os.makedirs(os.path.dirname(place))
            os.mkfifo(places[0])
            os.mkdir(places[1])
            os.symlink("/dev/zero", places[2])
            pathlib.Path(places[3]).write_text(EXAMPLE_KEY)
            accounts = [{"name": os.path.basename(home), "home": home, "user_id": 1} for home in homes]
            settings = {"authorizedkeysfile": [], "trustedusercakeys": "none"}
            with mock.patch.multiple(
                audit, read_accounts=lambda: accounts, read_ssh_settings=lambda: settings,
                find_match_blocks=lambda *arguments: None,
            ):
                result = audit.read_authorized_keys()
        self.assertEqual([file["user"] for file in result.value], ["good"])
        self.assertEqual(len(result.problems), 3)

    def test_key_files_in_match_blocks(self):
        blocks = [{"settings": ["AuthorizedKeysFile /etc/keys/%u .ssh/b", "PermitTTY no"]}]
        self.assertEqual(audit.list_match_values(blocks, "authorizedkeysfile"), ["/etc/keys/%u", ".ssh/b"])

    def test_options_on_the_command_line_of_sshd(self):
        output = (
            "ExecStart={ path=/usr/sbin/sshd ; argv[]=/usr/sbin/sshd -D $SSHD_OPTS ; ignore_errors=no }\n"
            'Environment="SSHD_OPTS=-o Port=23" A=hunter2\n'
        )
        self.assertEqual(
            audit.parse_ssh_start(output, {}), {"command": "/usr/sbin/sshd -D $SSHD_OPTS", "options": "-o Port=23"}
        )
        self.assertEqual(audit.parse_ssh_start(output, {"SSHD_OPTS": "-4"})["options"], "-4")

    def test_partial_result_names_what_is_missing(self):
        result = audit.run_check(lambda: audit.Partial([1], ["second part"]))
        self.assertEqual(result, {"status": "partial", "value": [1], "problems": ["second part"]})

    def test_refuses_to_run_without_root(self):
        with mock.patch.object(audit.os, "geteuid", return_value=1000), mock.patch.object(sys, "argv", ["fleet-audit"]):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as caught:
                audit.main()
        self.assertEqual(caught.exception.code, 2)

    def test_match_blocks_follow_includes(self):
        with tempfile.TemporaryDirectory() as folder:
            main, extra = os.path.join(folder, "main"), os.path.join(folder, "extra")
            pathlib.Path(main).write_text(f"Include {extra}\nPort 22\nMatch User mia\n  PasswordAuthentication yes\n")
            pathlib.Path(extra).write_text("match Address 192.0.2.0/24\n  PermitRootLogin=yes\n  SetEnv TOKEN=hunter2\n")
            blocks, problems = [], []
            audit.find_match_blocks(main, blocks, problems)
        self.assertEqual(problems, [])
        self.assertEqual([block["condition"] for block in blocks], ["Address 192.0.2.0/24", "User mia"])
        self.assertEqual(blocks[0]["settings"], ["PermitRootLogin yes", f"SetEnv TOKEN={audit.HIDDEN}"])
        self.assertEqual(blocks[1]["settings"], ["PasswordAuthentication yes"])


if __name__ == "__main__":
    unittest.main()
