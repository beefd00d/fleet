import { BlockList } from 'node:net';
import type { ReachKind } from '../../shared';
import { describeAddress } from '../machines/addressScope';

/**
 * Addresses that look public or like a machine of the tailnet, and are not. IPv6 can hold an IPv4 address, which would lead past every other
 * rule. The others answer with the secrets of a server at its provider, or are Tailscale itself.
 */
const neverAsked = new BlockList();
const ipv4Ranges: readonly [network: string, prefix: number][] = [
  // Tailscale, and the metadata of Alibaba.
  ['100.100.0.0', 24],
  ['100.100.100.0', 24],
  // The metadata of Oracle.
  ['192.0.0.0', 24],
  // The services that Azure gives to its own servers.
  ['168.63.129.16', 32],
  ['198.18.0.0', 15],
];
const ipv6Ranges: readonly [network: string, prefix: number][] = [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2001::', 32],
  ['2002::', 16],
  ['fec0::', 10],
  ['fd7a:115c:a1e0::53', 128],
];
ipv4Ranges.forEach(([network, prefix]) => neverAsked.addSubnet(network, prefix, 'ipv4'));
ipv6Ranges.forEach(([network, prefix]) => neverAsked.addSubnet(network, prefix, 'ipv6'));

/** Why Fleet asks this address for no monitor, or null. Looked at before every request, also after a redirect. */
export function findAddressProblem(text: string, reach: ReachKind): string | null {
  const { address, family, scope } = describeAddress(text);
  if (scope === null || neverAsked.check(address, family)) {
    return `${address} is not the address of a server, so Fleet does not check it`;
  }
  if (reach === 'internet' && scope !== 'public') {
    return `${address} is ${scope === 'tailnet' ? 'in your tailnet' : 'in a private network'}, and visitors on the internet cannot reach it`;
  }
  return reach === 'tailnet' && scope !== 'tailnet' ? `${address} is not in your tailnet` : null;
}
