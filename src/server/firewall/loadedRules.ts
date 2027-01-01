import type { AddressFamily, UfwRule } from '../../shared';
import { everywhereOf, fitsPort, isEverywhere, isLettingIn } from './rules';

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

const targetOfAction: Readonly<Record<string, string>> = { allow: 'ACCEPT', deny: 'DROP', reject: 'REJECT' };
const rejectKind = / --reject-with \S+/;

/** UFW makes one line of it for each protocol. One with a limit, a log or an application has more in it. */
export const isOneLine = (rule: UfwRule) =>
  Object.hasOwn(targetOfAction, rule.action) && !(rule.log ?? rule.to_application ?? rule.from_application);

/** Whether these lines are what UFW makes of the rules, in the same order, and nothing more. Each rule is one line here. */
export function areLoadedAs(rules: readonly UfwRule[], family: AddressFamily, lines: readonly string[]): boolean {
  return (
    rules.length === lines.length &&
    rules.every((rule, index) => {
      const { isPlain, ...parts } = readParts((lines[index] ?? '').replace(rejectKind, ''));
      const isForAny = parts.protocol === undefined;
      return (
        isPlain &&
        isForSame(rule, family, parts) &&
        parts.target === targetOfAction[rule.action] &&
        (rule.protocol !== 'any' || isForAny === (rule.to_port === 'any' && rule.from_port === 'any'))
      );
    })
  );
}

/** Whether a line of UFW's own chain can decide about TCP to one of these ports. In doubt it can. */
export function canDecideAbout(line: string, family: AddressFamily, ports: readonly number[]): boolean {
  const { chain, protocol, port } = readParts(line);
  if (chain !== `${prefixOf[family]}-user-input`) return false;
  // What comes after a "!" means the opposite.
  if (line.includes(' ! ')) return true;
  return protocol !== 'udp' && (port === undefined || ports.some((one) => fitsPort({ to_port: port }, one)));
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
