import { BlockList, isIPv6 } from 'node:net';
import { defaultSshPort, fleetSshPort, type OwnerRule } from '../../shared';
import { fitsPort } from './rules';

const tailnets = ['100.64.0.0/10', 'fd7a:115c:a1e0::/48'];
const privateNetworks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7', 'fe80::/10'];

function splitNetwork(text: string) {
  const [address = '', length] = text.split('/');
  const family = isIPv6(address) ? 'ipv6' : 'ipv4';
  return { address, family, length: Number(length ?? (family === 'ipv6' ? 128 : 32)) } as const;
}

function contains(network: string, other: string): boolean {
  const outer = splitNetwork(network);
  const inner = splitNetwork(other);
  if (outer.family !== inner.family || outer.length > inner.length) return false;
  const list = new BlockList();
  list.addSubnet(outer.address, outer.length, outer.family);
  return list.check(inner.address, inner.family);
}

/** Why Fleet shows no command for a rule on its own machine, or null. On others the role `firewall_rules` refuses the same. */
export function findCentralRuleProblem(
  { action, protocol, port, source }: OwnerRule,
  isAtHome: boolean,
): string | null {
  if (action === 'deny') {
    const isForTailnet =
      source === null || tailnets.some((network) => contains(source, network) || contains(network, source));
    return isForTailnet
      ? 'This would refuse your tailnet too, over which you get in. What no rule allows is refused already, so remove the rule that lets it in, or name the address to refuse'
      : null;
  }
  const opensSsh =
    protocol !== 'udp' && [defaultSshPort, fleetSshPort].some((one) => fitsPort({ to_port: port ?? 'any' }, one));
  const safe = [...tailnets, ...(isAtHome ? privateNetworks : [])];
  if (!opensSsh || (source !== null && safe.some((network) => contains(network, source)))) return null;
  return 'This rule would open SSH. The installer decides who reaches SSH on this machine';
}
