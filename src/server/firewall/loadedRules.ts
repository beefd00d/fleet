import type { AddressFamily, UfwRule } from '../../shared';
import { isNetwork } from './compareWaysIn';
import { everywhereOf, isEverywhere, isLettingIn } from './rules';

const fieldOfOption: Readonly<Record<string, keyof LoadedParts>> = {
  '-A': 'chain',
  '-s': 'source',
  '-d': 'destination',
  '-i': 'interfaceIn',
  '-o': 'interfaceOut',
  '-p': 'protocol',
  '--dport': 'port',
  '--dports': 'port',
  '--sport': 'sendingPort',
  '--sports': 'sendingPort',
  '-j': 'target',
};
/** They only say how the ports are read. */
const plainModules = ['tcp', 'udp', 'multiport'];

/** iptables puts a backslash before a quote in a text. A text that was cut has no end. */
const quotedOrPlain = /"(?:\\[\s\S]|[^"\\])*(?:"|$)|\S+/g;

interface LoadedParts {
  chain?: string;
  source?: string;
  destination?: string;
  interfaceIn?: string;
  interfaceOut?: string;
  protocol?: string;
  port?: string;
  sendingPort?: string;
  target?: string;
}

/** What iptables prints for a rule. `isPlain` when nothing else is in it. */
function readParts(line: string): LoadedParts & { isPlain: boolean } {
  // A comment can have anything in it, so what is in quotes is one word.
  const words = line.match(quotedOrPlain) ?? [];
  const parts: LoadedParts = {};
  let isPlain = words.length % 2 === 0;
  for (let index = 0; index < words.length; index += 1) {
    const field = fieldOfOption[words[index] ?? ''];
    const value = words[index + 1];
    const isModule = words[index] === '-m' && plainModules.includes(value ?? '');
    if (field && value !== undefined && parts[field] === undefined) parts[field] = value;
    else if (!isModule) {
      isPlain = false;
      continue;
    }
    index += 1;
  }
  return { ...parts, isPlain };
}

const withoutLength = (address: string) => address.replace(/\/(32|128)$/, '');
const isSamePlace = (address: string, loaded: string | undefined) =>
  loaded === undefined ? isEverywhere(address) : withoutLength(loaded) === withoutLength(address);
const isSamePort = (port: string, loaded: string | undefined) => (loaded ?? 'any') === port;

const prefixOf: Readonly<Record<AddressFamily, string>> = { ipv4: 'ufw', ipv6: 'ufw6' };
const chainOfDirection: Readonly<Record<string, string>> = { in: 'input', out: 'output', routed: 'forward' };

function isForSame(rule: UfwRule, family: AddressFamily, parts: LoadedParts): boolean {
  return (
    rule.family === family &&
    parts.chain === `${prefixOf[family]}-user-${chainOfDirection[rule.direction] ?? ''}` &&
    isSamePlace(rule.from_address, parts.source) &&
    isSamePlace(rule.to_address, parts.destination) &&
    isSamePort(rule.to_port, parts.port) &&
    isSamePort(rule.from_port, parts.sendingPort) &&
    (rule.interface_in ?? undefined) === parts.interfaceIn &&
    (rule.interface_out ?? undefined) === parts.interfaceOut &&
    // UFW makes one for TCP and one for UDP when a rule with a port names neither.
    (rule.protocol === 'any' || rule.protocol === parts.protocol)
  );
}

/** Whether this loaded rule is what UFW makes of a rule, and nothing more. For rules in the form that Fleet adds. */
export function isMadeOf(rule: UfwRule, family: AddressFamily, line: string): boolean {
  const { isPlain, ...parts } = readParts(line);
  if (!isPlain || rule.log || !isForSame(rule, family, parts)) return false;
  if (rule.protocol === 'any' && parts.protocol && (rule.to_port === 'any' || !['tcp', 'udp'].includes(parts.protocol)))
    return false;
  return parts.target === (isLettingIn(rule) ? 'ACCEPT' : 'DROP') && ['allow', 'deny'].includes(rule.action);
}

const refusingTargets = ['DROP', 'REJECT'];
/** They decide nothing. UFW writes the name of an application as a comment. */
const additions = / --reject-with \S+| -m comment --comment (?:"(?:\\[\s\S]|[^"\\])*"|[^\s"]+)/g;

interface LoadedWays {
  /** Nobody gets in who does not get in by these. */
  atMost: UfwRule[];
  /** Whoever gets in by these does get in. */
  atLeast: UfwRule[];
  /** As if every other chain that a line jumps to came back without an answer. */
  withoutJumps: UfwRule[];
}

/** What the loaded lines of UFW's own chain decide about TCP. A line that says more than a rule can is left out or made wider. */
export function readLoadedWays(family: AddressFamily, lines: readonly string[]): LoadedWays {
  const ways: LoadedWays = { atMost: [], atLeast: [], withoutJumps: [] };
  const [acceptLimited, refuseLimited, log] = ['limit-accept', 'limit', 'logging-input'].map(
    (name) => `${prefixOf[family]}-user-${name}`,
  );
  for (const original of lines) {
    const line = original.replace(additions, '');
    const { isPlain, ...parts } = readParts(line);
    const { target } = parts;
    if (parts.chain !== `${prefixOf[family]}-user-input` || !target || isLogging(line)) continue;
    // Whoever tries too often is refused only for a while.
    if (target === log || target === refuseLimited) continue;
    // What comes after a "!" means the opposite.
    const isReadable =
      !line.includes(' ! ') &&
      [parts.source, parts.destination].every((address) => address === undefined || isNetwork(address));
    if (isReadable && !['tcp', 'all', undefined].includes(parts.protocol)) continue;
    const isRefusing = refusingTargets.includes(target);
    const isAccepting = target === 'ACCEPT' || target === acceptLimited;
    const rule: UfwRule = {
      family,
      action: isRefusing ? 'deny' : 'allow',
      direction: 'in',
      protocol: 'tcp',
      to_address: (isReadable && parts.destination) || everywhereOf[family],
      to_port: (isReadable && parts.port) || 'any',
      to_application: null,
      from_address: (isReadable && parts.source) || everywhereOf[family],
      from_port: (isReadable && parts.sendingPort) || 'any',
      from_application: null,
      interface_in: (isReadable && parts.interfaceIn) || null,
      interface_out: null,
      log: null,
      comment: '',
    };
    const isExact = isPlain && isReadable;
    if (isExact || !isRefusing) ways.atMost.push(rule);
    if (isRefusing || (isExact && isAccepting)) ways.withoutJumps.push(rule);
    if (!isAccepting) ways.atLeast.push({ ...rule, action: 'deny' });
    else if (isExact) ways.atLeast.push(rule);
  }
  return ways;
}

/** Its line names no protocol, while one with a port has a line for TCP and one for UDP. */
const isForEveryProtocol = (rule: UfwRule) =>
  rule.protocol === 'any' && rule.to_port === 'any' && rule.from_port === 'any';

/** What a `ufw delete` leaves that loads no files. For each line that the rule makes it takes the first one like it, also when another rule made that one. */
export function leaveOut(rules: readonly UfwRule[], family: AddressFamily, lines: readonly string[]): string[] {
  const left = [...lines];
  for (const rule of rules) {
    const own = left.filter(
      (line) =>
        mayBelongTo(rule, family, line) &&
        !(isForEveryProtocol(rule) && readParts(line).protocol) &&
        isLettingIn(rule) !== refusingTargets.includes(readParts(line).target ?? ''),
    );
    for (const line of new Set(own)) left.splice(left.indexOf(line), 1);
  }
  return left;
}

/** Whether this loaded rule can go when the rule goes. One with a limit or a log has more lines, and other targets. */
export const mayBelongTo = (rule: UfwRule, family: AddressFamily, line: string) =>
  isForSame(rule, family, readParts(line));

/** UFW writes these for its level of logging, which the role `firewall` sets. They decide about no packet. */
export function isLogging(line: string): boolean {
  const { chain = '', target } = readParts(line);
  return target === 'LOG' || (target === 'RETURN' && /^ufw6?-(?:[a-z]+-)?logging-/.test(chain));
}

/** Made of a rule that lets something in. When it goes, nobody gets in who did not before. */
export function isLettingInByRule(line: string): boolean {
  const { chain = '', target } = readParts(line);
  return target === 'ACCEPT' && /^ufw6?-user-input$/.test(chain);
}

/** The rules that this loaded line can be made of, when nothing else is in it. */
export function readRulesOfLoaded(family: AddressFamily, line: string, comment: string): UfwRule[] {
  const { isPlain, chain, protocol = 'any', target, ...parts } = readParts(line);
  const action = target === 'ACCEPT' ? 'allow' : target === 'DROP' ? 'deny' : null;
  if (!isPlain || !action || chain !== `${prefixOf[family]}-user-input`) return [];
  return [...new Set([protocol, 'any'])].map((ofRule) => ({
    family,
    action,
    direction: 'in',
    protocol: ofRule,
    to_address: withoutLength(parts.destination ?? everywhereOf[family]),
    to_port: parts.port ?? 'any',
    to_application: null,
    from_address: withoutLength(parts.source ?? everywhereOf[family]),
    from_port: parts.sendingPort ?? 'any',
    from_application: null,
    interface_in: parts.interfaceIn ?? null,
    interface_out: parts.interfaceOut ?? null,
    log: null,
    comment,
  }));
}
