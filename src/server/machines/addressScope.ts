import { BlockList, isIPv6 } from 'node:net';
import type { AddressFamily, AddressScope } from '../../shared';

const listOf = (ranges: [network: string, prefix: number, family: AddressFamily][]) => {
  const list = new BlockList();
  ranges.forEach(([network, prefix, family]) => list.addSubnet(network, prefix, family));
  return list;
};

// The first of these is also used by providers for their own customers. Typed by the owner, it is Tailscale's.
const tailnet = listOf([
  ['100.64.0.0', 10, 'ipv4'],
  ['fd7a:115c:a1e0::', 48, 'ipv6'],
]);
const privateNetworks = listOf([
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['fc00::', 7, 'ipv6'],
]);
// Never the address of one machine: this machine itself, link-local and multicast.
const unusable = listOf([
  ['0.0.0.0', 8, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['224.0.0.0', 3, 'ipv4'],
  ['::', 127, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['ff00::', 8, 'ipv6'],
]);

// IPv4 written as IPv6. In a BlockList this range would also match every plain IPv4 address.
const mappedStart = '::ffff:';

export interface DescribedAddress {
  address: string;
  family: AddressFamily;
  /** Null when no machine can have this address. */
  scope: AddressScope | null;
}

/** IPv6 in the one spelling of RFC 5952, so that the same address cannot be stored twice. */
const normalize = (address: string) =>
  isIPv6(address) ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;

export function describeAddress(text: string): DescribedAddress {
  const address = normalize(text);
  const family = isIPv6(address) ? 'ipv6' : 'ipv4';
  const isIn = (list: BlockList) => list.check(address, family);
  if (isIn(unusable) || address.startsWith(mappedStart)) return { address, family, scope: null };
  if (isIn(tailnet)) return { address, family, scope: 'tailnet' };
  return { address, family, scope: isIn(privateNetworks) ? 'private' : 'public' };
}
