"""Decides which interfaces of a node lead only to guests, and which ports may be opened. Used by the role's variables."""

import ipaddress
import re

# Proxmox makes a bridge for each network card of a guest that has a firewall. The node itself has no address on it.
GUEST_FIREWALL_BRIDGE = "fwbr"
# The network card of a virtual machine. Another tap can be the end of a VPN.
GUEST_TAP = re.compile(r"^tap[0-9]+i[0-9]+$")
# The overlay networks between nodes, and the dummy that some bridges need to come up.
HARMLESS_PORT_KINDS = {"dummy", "vxlan"}
KNOWN_INTERFACES = {"lo", "tailscale0"}
OPEN_PORT = re.compile(r"^([1-9][0-9]{0,4})(?::([1-9][0-9]{0,4}))?/(tcp|udp)$")
HIGHEST_PORT = 65535


def kind_of(interface):
    return interface.get("linkinfo", {}).get("info_kind")


def find_devices(routes):
    return {hop["dev"] for route in routes for hop in [route, *route.get("nexthops", [])] if "dev" in hop}


def leads_only_to_guests(name, interfaces, with_route, visited=frozenset()):
    """`interfaces` by name. `visited` ends the way back through a pair of connected bridges."""
    if name in visited:
        return True
    if name in with_route or name not in interfaces:
        return False
    interface = interfaces[name]
    kind = kind_of(interface)

    def continues_to(other):
        return leads_only_to_guests(other, interfaces, with_route, visited | {name})

    if kind == "bridge":
        return all(continues_to(port) for port, details in interfaces.items() if details.get("master") == name)
    if kind == "vlan":
        return continues_to(interface.get("link"))
    if kind == "veth":
        # The other end is named only when it is on the node too, and not in a container. It can be in a bridge with a way out.
        beyond = interfaces.get(interface.get("link"), {}).get("master")
        return beyond is None or continues_to(beyond)
    if kind == "tun":
        return bool(GUEST_TAP.match(name))
    return kind in HARMLESS_PORT_KINDS


def find_internal_interfaces(interfaces, routes):
    """Bridges without a way out, and the VLANs of the node on them. The addresses do not count: some hold public ones that
    are routed to guests. `interfaces` is `ip -json -details address show`, `routes` the default routes of both families."""
    with_route = find_devices(routes)
    by_name = {interface["ifname"]: interface for interface in interfaces}
    return sorted(
        interface["ifname"]
        for interface in interfaces
        if (kind_of(interface) == "bridge" or kind_of(interface) == "vlan" and "master" not in interface)
        and not interface["ifname"].startswith(GUEST_FIREWALL_BRIDGE)
        and leads_only_to_guests(interface["ifname"], by_name, with_route)
    )


def find_addressed_interfaces(interfaces):
    """Those on which somebody can have used the node so far."""
    return sorted(
        interface["ifname"]
        for interface in interfaces
        if interface["ifname"] not in KNOWN_INTERFACES
        and any(not ipaddress.ip_address(entry["local"]).is_link_local for entry in interface.get("addr_info", []))
    )


def find_home_network_problems(text):
    try:
        network = ipaddress.ip_network(text)
    except ValueError as problem:
        return [f"fleet_home_network: {problem}"]
    if network.version != 4 or not network.is_private:
        return [f"fleet_home_network: {text} is not a private IPv4 network"]
    return []


def parse_range(text):
    first, _, last = text.partition(":")
    return int(first), int(last or first)


def find_open_port_problems(open_ports, closed_ports):
    """`closed_ports` has a list such as "22,5900:5999" for each protocol."""
    problems = []
    for port in open_ports:
        match = OPEN_PORT.match(str(port))
        if not match:
            problems.append(f"{port} is not written like 443/tcp or 60000:61000/udp")
            continue
        first, last = int(match[1]), int(match[2] or match[1])
        if last > HIGHEST_PORT or first > last:
            problems.append(f"{port} is not a range of ports")
            continue
        for closed in closed_ports[match[3]].split(","):
            closed_first, closed_last = parse_range(closed)
            if first <= closed_last and closed_first <= last:
                problems.append(f"{port} includes {closed}, which this role closes")
    return problems


class FilterModule:
    def filters(self):
        return {
            "proxmox_firewall_addressed": find_addressed_interfaces,
            "proxmox_firewall_devices": lambda routes: sorted(find_devices(routes)),
            "proxmox_firewall_home_network_problems": find_home_network_problems,
            "proxmox_firewall_internal_interfaces": find_internal_interfaces,
            "proxmox_firewall_open_port_problems": find_open_port_problems,
        }
