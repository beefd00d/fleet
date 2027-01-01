import { BlockList, isIPv6 } from 'node:net';
import type { AddressFamily, AddressScope, HostingKind } from '../../shared';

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
const privateIpv4Ranges: [network: string, prefix: number, family: AddressFamily][] = [
  ['10.0.0.0', 8, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
];
const privateNetworks = listOf([...privateIpv4Ranges, ['fc00::', 7, 'ipv6']]);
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

// Public by their form, and still never the address of a machine on the internet: documentation, tests, and old ways from IPv4 to IPv6.
const reserved = listOf([
  ['192.0.0.0', 24, 'ipv4'],
  ['192.0.2.0', 24, 'ipv4'],
  ['192.88.99.0', 24, 'ipv4'],
  ['198.18.0.0', 15, 'ipv4'],
  ['198.51.100.0', 24, 'ipv4'],
  ['203.0.113.0', 24, 'ipv4'],
  ['2001::', 23, 'ipv6'],
  ['2001:db8::', 32, 'ipv6'],
  ['2002::', 16, 'ipv6'],
  ['3fff::', 20, 'ipv6'],
]);
/** Everything else of IPv6 is not given out yet, or is for another use. */
const globalIpv6 = listOf([['2000::', 3, 'ipv6']]);

// IPv4 written as IPv6. In a BlockList this range would also match every plain IPv4 address.
const mappedStart = '::ffff:';

export interface DescribedAddress {
  address: string;
  family: AddressFamily;
  /** Null when no machine can have this address. */
  scope: AddressScope | null;
}

/** IPv6 in the one spelling of RFC 5952, so that the same address cannot be stored twice. */
export const normalizeAddress = (address: string) =>
  isIPv6(address) ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;

export function describeAddress(text: string): DescribedAddress {
  const address = normalizeAddress(text);
  const family = isIPv6(address) ? 'ipv6' : 'ipv4';
  const isIn = (list: BlockList) => list.check(address, family);
  if (isIn(unusable) || address.startsWith(mappedStart)) return { address, family, scope: null };
  if (isIn(tailnet)) return { address, family, scope: 'tailnet' };
  return { address, family, scope: isIn(privateNetworks) ? 'private' : 'public' };
}

/** Whether it can be the address of a machine on the internet. Only such an address may be sent to an outside service. */
export function isOnInternet(text: string): boolean {
  const { address, family, scope } = describeAddress(text);
  return (
    scope === 'public' && !reserved.check(address, family) && (family === 'ipv4' || globalIpv6.check(address, family))
  );
}

/** The address does not say whose private network it is in. A machine at home is in the owner's. */
export const scopeAt = (scope: AddressScope, hosting: HostingKind): AddressScope =>
  scope === 'private' && hosting === 'home' ? 'lan' : scope;

const bitsPerByte = 8;
/** A smaller range has no room for another machine. */
const longestSharedPrefix = 30;

/**
 * The network that a private IPv4 address is in, such as `192.168.1.0/24`. Null for one with no other machine in it, and for
 * one that is wider than its private range, because a rule for it would let the internet in.
 */
export function privateIpv4NetworkOf(address: string, prefix: number): string | null {
  const isWithinPrivateRange = privateIpv4Ranges.some(
    ([network, rangePrefix, family]) =>
      prefix >= rangePrefix && listOf([[network, rangePrefix, family]]).check(address),
  );
  if (!isWithinPrivateRange || prefix > longestSharedPrefix) return null;
  const masked = address.split('.').map((byte, index) => {
    const kept = Math.min(Math.max(prefix - index * bitsPerByte, 0), bitsPerByte);
    return Number(byte) & (0xff << (bitsPerByte - kept));
  });
  return `${masked.join('.')}/${prefix}`;
}

const ipv6Bits = 128;
const ipv6Groups = 8;
const bitsPerGroup = 16;

/** The range that an IPv6 address is in, such as `2001:db8::/64`. Null for a range of only one address. */
export function networkOf(address: string, prefix: number): string | null {
  if (prefix >= ipv6Bits) return null;
  const [start = '', end] = address.split('::');
  const groupsIn = (part: string | undefined) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []);
  const before = groupsIn(start);
  const after = groupsIn(end);
  const groups = [...before, ...Array<number>(ipv6Groups - before.length - after.length).fill(0), ...after];
  const masked = groups.map((group, index) => {
    const kept = Math.min(Math.max(prefix - index * bitsPerGroup, 0), bitsPerGroup);
    return group & (0xffff << (bitsPerGroup - kept));
  });
  return `${normalizeAddress(masked.map((group) => group.toString(16)).join(':'))}/${prefix}`;
}
