import { isIP, isIPv6 } from 'node:net';
import { addressFamilies, type AddressFamily, type UfwRule } from '../../shared';
import { normalizeAddress } from '../machines/addressScope';
import { everywhereOf, fitsPort, isEverywhere, isLettingIn, tailnetInterface } from './rules';

interface Network {
  family: AddressFamily;
  length: number;
  /** The bits of `length`, as a number. */
  start: bigint;
}

const bitsOf: Readonly<Record<AddressFamily, number>> = { ipv4: 32, ipv6: 128 };

/** The groups of an IPv6 address in the spelling of RFC 5952, which has no IPv4 in it. */
function readGroups(address: string): string[] {
  const [head = '', tail] = normalizeAddress(address).split('::');
  const before = head ? head.split(':') : [];
  if (tail === undefined) return before;
  const after = tail ? tail.split(':') : [];
  return [...before, ...Array<string>(8 - before.length - after.length).fill('0'), ...after];
}

/** Whether `readNetwork` can read it. The machine decides what is in a rule. */
export function isNetwork(text: string): boolean {
  const [address = '', prefix, ...rest] = text.split('/');
  const family = isIP(address);
  if (family === 0 || address.includes('%') || rest.length > 0) return false;
  return prefix === undefined || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= bitsOf[family === 6 ? 'ipv6' : 'ipv4']);
}

export function readNetwork(text: string): Network {
  const [address = '', prefix] = text.split('/');
  const family = isIPv6(address) ? 'ipv6' : 'ipv4';
  const length = Number(prefix ?? bitsOf[family]);
  const value =
    family === 'ipv6'
      ? readGroups(address).reduce((sum, group) => (sum << 16n) | BigInt(`0x${group}`), 0n)
      : address.split('.').reduce((sum, part) => (sum << 8n) | BigInt(part), 0n);
  return { family, length, start: value >> BigInt(bitsOf[family] - length) };
}

export const isWithin = (inner: Network, outer: Network) =>
  inner.family === outer.family &&
  inner.length >= outer.length &&
  inner.start >> BigInt(inner.length - outer.length) === outer.start;

const tailnets = ['100.64.0.0/10', 'fd7a:115c:a1e0::/48'].map(readNetwork);
const privateNetworks = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7', 'fe80::/10'].map(readNetwork);

export const isInTailnet = (network: Network) => tailnets.some((tailnet) => isWithin(network, tailnet));
export const overlapsTailnet = (network: Network) =>
  isInTailnet(network) || tailnets.some((tailnet) => isWithin(tailnet, network));
/** On a machine at home SSH from its own network is the owner's second way in. */
export const isKnownSource = (network: Network, homeNetwork: string | null) =>
  isInTailnet(network) || (homeNetwork !== null && privateNetworks.some((other) => isWithin(network, other)));

export interface MachineOfRules {
  /** Its public SSH is closed. */
  isLocked: boolean;
  /** Null for a machine that is not at home. */
  homeNetwork: string | null;
  sshPorts: readonly number[];
  /** What no rule refuses gets in. */
  letsInByDefault: boolean;
}

export interface Difference {
  kind: 'opened' | 'closed_to_tailnet' | 'closed_to_home';
  port: number;
  /** The rule that decides after the change, or null when none fits. */
  rule: UfwRule | null;
}

const otherInterface = '';
const loopbackInterface = 'lo';

const isInterface = (named: string | null, name: string) =>
  named === null || named === name || (named.endsWith('+') && name.startsWith(named.slice(0, -1)));

const addressOf = (rule: UfwRule, end: 'to_address' | 'from_address') =>
  readNetwork(isEverywhere(rule[end]) ? everywhereOf[rule.family] : rule[end]);

const keyOf = ({ length, start }: Network) => `${length} ${start}`;
const unique = (networks: Network[]) => [...new Map(networks.map((network) => [keyOf(network), network])).values()];

/** One sending port for every part into which the rules divide them. */
const listSendingPorts = (rules: readonly UfwRule[]) => [
  ...new Set([
    1,
    ...rules
      .filter(({ from_port: ports }) => ports !== 'any')
      .flatMap(({ from_port: ports }) => ports.split(','))
      .flatMap((part) => {
        const [first = '', last = first] = part.split(':');
        return [Number(first), Math.min(Number(last) + 1, 65_535)];
      }),
  ]),
];

/** Tells for a network of senders which of the rules comes first. The rules are of one address family and fit the port. */
function orderRules(
  rules: readonly UfwRule[],
  way: { destination: Network; interfaceName: string; sendingPort: number },
) {
  const first = new Map<string, { place: number; rule: UfwRule }>();
  const lengths = new Set<number>();
  rules.forEach((rule, place) => {
    if (!isInterface(rule.interface_in, way.interfaceName)) return;
    if (!fitsPort({ to_port: rule.from_port }, way.sendingPort)) return;
    if (!isWithin(way.destination, addressOf(rule, 'to_address'))) return;
    const source = addressOf(rule, 'from_address');
    lengths.add(source.length);
    if (!first.has(keyOf(source))) first.set(keyOf(source), { place, rule });
  });
  return ({ family, length, start }: Network): UfwRule | null =>
    [...lengths]
      .filter((one) => one <= length)
      .flatMap((one) => first.get(keyOf({ family, length: one, start: start >> BigInt(length - one) })) ?? [])
      .sort((one, other) => one.place - other.place)[0]?.rule ?? null;
}

/**
 * What a change of the rules does to SSH, or null. The first rule that fits decides, so taking one away can uncover another. The program
 * `fleet-firewall-rules` judges the same way on the machine, and both have the cases in
 * `bootstrap/roles/firewall_rules/tests/results.json` as their test. Every network that a rule names stands for its addresses that no
 * smaller one has, and each of these parts has one answer.
 */
export function compareWaysIn(
  before: readonly UfwRule[],
  after: readonly UfwRule[],
  { isLocked, homeNetwork, sshPorts, letsInByDefault }: MachineOfRules,
): Difference | null {
  const isIn = (rule: UfwRule | null) => (rule ? isLettingIn(rule) : letsInByDefault);
  const home = homeNetwork === null ? null : readNetwork(homeNetwork);

  function judge(network: Network, interfaceName: string, isOpened: boolean): Difference['kind'] | null {
    const isTailnet = interfaceName === tailnetInterface;
    if (isOpened) return isLocked && !isTailnet && !isKnownSource(network, homeNetwork) ? 'opened' : null;
    if (isTailnet) return isInTailnet(network) ? 'closed_to_tailnet' : null;
    // One address at home can be refused.
    const isHome = interfaceName === otherInterface && home && isWithin(network, home);
    return isHome && network.length < bitsOf[network.family] ? 'closed_to_home' : null;
  }

  for (const port of sshPorts) {
    for (const family of addressFamilies) {
      const [old, present] = [before, after].map((rules) =>
        rules.filter(
          (rule) =>
            rule.family === family &&
            rule.direction === 'in' &&
            ['any', 'tcp'].includes(rule.protocol) &&
            fitsPort(rule, port),
        ),
      ) as [UfwRule[], UfwRule[]];
      const both = [...old, ...present];
      const whole = readNetwork(everywhereOf[family]);
      const known = [...tailnets, ...privateNetworks, ...(home ? [home] : [])].filter((one) => one.family === family);
      const senders = unique([whole, ...known, ...both.map((rule) => addressOf(rule, 'from_address'))]);
      const interfaces = new Set([
        otherInterface,
        tailnetInterface,
        ...both.flatMap((rule) => rule.interface_in ?? []),
      ]);
      interfaces.delete(loopbackInterface);
      for (const destination of unique([whole, ...both.map((rule) => addressOf(rule, 'to_address'))])) {
        for (const interfaceName of interfaces) {
          for (const sendingPort of listSendingPorts(both)) {
            const way = { destination, interfaceName, sendingPort };
            const findOld = orderRules(old, way);
            const findPresent = orderRules(present, way);
            for (const network of senders) {
              const rule = findPresent(network);
              if (isIn(findOld(network)) === isIn(rule)) continue;
              const kind = judge(network, interfaceName, isIn(rule));
              if (kind) return { kind, port, rule };
            }
          }
        }
      }
    }
  }
  return null;
}
