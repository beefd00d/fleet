import {
  addressFamilies,
  ownerRuleSchema,
  ufwRuleSchema,
  type AddressFamily,
  type JsonValue,
  type OwnerRule,
  type UfwRule,
} from '../../shared';
import { markOf } from '../checks/observation';

export const ownerComment = 'fleet owner';
export const fleetComment = 'fleet';
export const tailnetInterface = 'tailscale0';
export const everywhereOf: Readonly<Record<AddressFamily, string>> = { ipv4: '0.0.0.0/0', ipv6: '::/0' };
const everywhere: readonly string[] = [...Object.values(everywhereOf), 'any'];
const letsIn: readonly string[] = ['allow', 'limit'];

export const isEverywhere = (address: string) => everywhere.includes(address);
export const isLettingIn = ({ action }: Pick<UfwRule, 'action'>) => letsIn.includes(action);

/** UFW has one rule for each address family, which are one rule for the owner. */
const withoutFamily = (rule: UfwRule) => ({
  ...rule,
  family: null,
  // UFW has one rule for each protocol of an application, and removes them together.
  ...((rule.to_application ?? rule.from_application) && { protocol: null }),
  ...(rule.to_application && { to_port: null }),
  ...(rule.from_application && { from_port: null }),
  to_address: isEverywhere(rule.to_address) ? 'any' : rule.to_address,
  from_address: isEverywhere(rule.from_address) ? 'any' : rule.from_address,
});

export const markOfRule = (rule: UfwRule) =>
  markOf(
    'ufw rule',
    JSON.stringify(Object.entries(withoutFamily(rule)).sort(([first], [second]) => first.localeCompare(second))),
  );

/** What `firewall_state.rules` holds for UFW. */
export const readUfwRules = (rules: readonly JsonValue[]): UfwRule[] =>
  rules.flatMap((rule) => ufwRuleSchema.safeParse(rule).data ?? []);

/** One entry for each rule as the owner knows it. */
export function groupRules(rules: readonly UfwRule[]): { mark: string; rules: UfwRule[] }[] {
  const groups = new Map<string, UfwRule[]>();
  for (const rule of rules) {
    const mark = markOfRule(rule);
    groups.set(mark, [...(groups.get(mark) ?? []), rule]);
  }
  return [...groups].map(([mark, members]) => ({ mark, rules: members }));
}

const verbs: Readonly<Record<string, string>> = {
  allow: 'Allows',
  limit: 'Allows, with a rate limit per address,',
  deny: 'Drops',
  reject: 'Rejects',
};

function describePort({ protocol, to_port: port, to_application: application }: UfwRule): string {
  const name = protocol === 'any' ? '' : `${protocol.toUpperCase()} `;
  if (application) return `the application ${application}`;
  if (port === 'any') return protocol === 'any' ? 'everything' : `everything over ${name.trim()}`;
  return `${name}port ${port.replace(':', ' to ').replaceAll(',', ', ')}`;
}

/** In plain words. All of it is text of the machine, which the caller cuts. */
export function describeInWords([rule, ...others]: UfwRule[]): string {
  if (!rule) return '';
  const isForBoth = others.some(({ family }) => family !== rule.family);
  const isFromEverywhere = isEverywhere(rule.from_address);
  const from = isFromEverywhere ? 'everywhere' : rule.from_address;
  const family = isForBoth || !isFromEverywhere ? '' : `, only over ${rule.family === 'ipv6' ? 'IPv6' : 'IPv4'}`;
  const isWayIn = rule.direction === 'in';
  const verb = isWayIn
    ? (verbs[rule.action] ?? rule.action)
    : `${rule.direction === 'out' ? 'Outgoing' : 'Forwarded to another network'}: ${rule.action}`;
  const network = rule.interface_in === tailnetInterface ? 'the tailnet' : `the network interface ${rule.interface_in}`;
  return [
    verb,
    describePort(rule),
    rule.interface_in && isFromEverywhere ? `from ${network}` : `from ${from}`,
    ...(rule.interface_in && !isFromEverywhere ? [`on ${network}`] : []),
    ...(rule.from_port === 'any' ? [] : [`and source port ${rule.from_port}`]),
    ...(rule.from_application ? [`and source application ${rule.from_application}`] : []),
    ...(isEverywhere(rule.to_address) ? [] : [`to ${rule.to_address}`]),
    ...(rule.interface_out ? [`out on ${rule.interface_out}`] : []),
    ...(rule.log ? ['and logs it'] : []),
  ]
    .join(' ')
    .concat(family);
}

/** What the form shows for a rule, or null when the form cannot say all of it. */
export function toOwnerRule(rule: UfwRule): OwnerRule | null {
  const isPlain =
    rule.comment === ownerComment &&
    rule.direction === 'in' &&
    isEverywhere(rule.to_address) &&
    rule.from_port === 'any' &&
    !(rule.to_application ?? rule.from_application ?? rule.interface_in ?? rule.interface_out ?? rule.log);
  if (!isPlain) return null;
  const parsed = ownerRuleSchema.safeParse({
    action: rule.action,
    protocol: rule.protocol,
    port: rule.to_port === 'any' ? null : rule.to_port,
    source: isEverywhere(rule.from_address) ? null : rule.from_address,
  });
  return parsed.data ?? null;
}

const isNumber = (text: string) => /^\d+$/.test(text);

export const fitsPort = ({ to_port: ports }: Pick<UfwRule, 'to_port'>, port: number): boolean =>
  ports === 'any' ||
  ports.split(',').some((part) => {
    const [first = '', last = first] = part.split(':');
    return isNumber(first) && isNumber(last) && Number(first) <= port && port <= Number(last);
  });

interface PortUse {
  protocol: string;
  port: number;
}
interface WhoGetsIn {
  isForEverybody: boolean;
  places: string[];
}

/** Who gets through UFW to a port, over IPv4 or IPv6. */
export function findWhoGetsIn(rules: readonly UfwRule[], use: PortUse, defaultIn: string | null): WhoGetsIn {
  const found = addressFamilies.map((family) =>
    findWhoGetsInOver(
      rules.filter((rule) => rule.family === family),
      use,
      defaultIn,
    ),
  );
  return {
    isForEverybody: found.some(({ isForEverybody }) => isForEverybody),
    places: found.flatMap(({ places }) => places),
  };
}

/** The first rule that fits counts, and a rule for some addresses says nothing about the others. */
function findWhoGetsInOver(
  rules: readonly UfwRule[],
  { protocol, port }: PortUse,
  defaultIn: string | null,
): WhoGetsIn {
  const places: string[] = [];
  for (const rule of rules) {
    if (rule.direction !== 'in') continue;
    if ((rule.protocol !== 'any' && rule.protocol !== protocol) || !fitsPort(rule, port)) continue;
    const isForEverybody = isEverywhere(rule.from_address) && !rule.interface_in && rule.from_port === 'any';
    if (isForEverybody && isEverywhere(rule.to_address)) return { isForEverybody: isLettingIn(rule), places };
    if (!isLettingIn(rule)) continue;
    places.push(
      isEverywhere(rule.from_address) && rule.interface_in
        ? rule.interface_in === tailnetInterface
          ? 'the tailnet'
          : `the network interface ${rule.interface_in}`
        : rule.from_address,
    );
  }
  return { isForEverybody: defaultIn === 'allow', places };
}
