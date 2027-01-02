import { and, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import {
  findSetupExclusion,
  firewallTypes,
  isProxmoxNode,
  isServer,
  readAuditCheck,
  type Audit,
  type AuditValue,
  type FirewallPage,
  type ShownPort,
  type ShownRule,
  type UfwRule,
} from '../../shared';
import { readActual } from '../checks/compare';
import { showText, subjectOf } from '../checks/observation';
import { isChecking } from '../checks/readChecks';
import type { Reader } from '../database/connection';
import { checkResult, firewallState, machine } from '../database/schema';
import { readSavedAudit } from '../detection/savedAudit';
import { formatMoment } from '../formatMoment';
import { findChangeProblem } from '../fixes/findChangeProblem';
import { readMainRoleCode } from '../machines/mainRole';
import type { AccessSettings } from '../ssh/access';
import {
  describeInWords,
  findWhoGetsIn,
  fitsPort,
  fleetComment,
  groupRules,
  isLettingIn,
  ownerComment,
  readUfwRules,
  tailnetInterface,
  toOwnerRule,
} from './rules';

type Listening = AuditValue<'exposure.listening'>[number];
type Published = AuditValue<'exposure.container_ports'>;

const outsideChecks = ['ssh_public_ports', 'exposure_from_outside'];
const dockerProxy = '/docker-proxy';
const places: Readonly<Record<string, string>> = {
  any: 'All addresses',
  loopback: 'Only the machine itself',
  tailnet: 'The tailnet address',
  private: 'A private address',
};

const valueOf = <Value>(answer: { status: string } | { status: string; value: Value }) =>
  'value' in answer ? answer.value : null;

function readPublished(audit: Audit): Published | null {
  return valueOf<Published>(readAuditCheck(audit, 'exposure.container_ports'));
}

/** All that the firewall of a machine lets in, and what listens behind it. Null until Fleet has looked at the machine. */
export function readFirewallPage(database: Reader, machineId: string, settings: AccessSettings): FirewallPage | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const state = database.select().from(firewallState).where(eq(firewallState.machineId, machineId)).get();
  if (!target || !state || !isServer(target.kind)) return null;
  const mainRoleCode = readMainRoleCode(database, machineId);
  if (findSetupExclusion(target.kind, mainRoleCode)) return null;
  const audit = readSavedAudit(database, machineId)?.audit ?? null;
  const ufwRules = state.type === firewallTypes[0] ? readUfwRules(state.rules) : [];
  const listening = audit && valueOf<Listening[]>(readAuditCheck(audit, 'exposure.listening'));
  const published = audit && readPublished(audit);
  const isNode = isProxmoxNode(mainRoleCode);
  return {
    type: state.type,
    isActive: state.active,
    startsAtBoot: state.startsOnBoot,
    defaultIn: state.defaultIn,
    defaultOut: state.defaultOut,
    logging: state.logging,
    coversIpv6: state.ipv6,
    hasDockerRules: state.dockerRulesPresent,
    rules: isNode ? state.rules.map(showNodeRule) : showUfwRules(ufwRules, listening, published),
    ports:
      listening &&
      showPorts(listening, published, {
        isOff: state.active === false,
        // The rules of a node are for its guests too, so nothing here says which of them counts for a port.
        findPlaces: isNode ? () => null : (entry) => findWhoGetsIn(ufwRules, entry, state.defaultIn),
        outside: readOutside(database, machineId),
      }),
    problem: isNode
      ? 'Fleet only shows the firewall of a Proxmox node. Change it in the web interface of Proxmox'
      : findChangeProblem(database, machineId, settings),
    hasCommands: target.isCentral,
    checkedAt: formatMoment(state.checkedAt),
    isChecking: isChecking(database, machineId),
  };
}

/** One rule of Proxmox, as `firewall_state.rules` holds it. */
const nodeRuleSchema = z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).catch({});

function showNodeRule(rule: unknown, index: number): ShownRule {
  const fields = nodeRuleSchema.parse(rule);
  const text = (name: string) => String(fields[name] ?? '');
  const comment = text('comment');
  const isOn = fields.enabled !== false;
  const words = Object.entries(fields)
    .filter(([name, value]) => value !== null && !['comment', 'level', 'owner', 'enabled'].includes(name))
    .map(([name, value]) => `${name.replaceAll('_', ' ')} ${String(value)}`);
  const place = `${text('level')}${text('owner') && ` ${text('owner')}`}`;
  return {
    mark: `${index}`,
    text: showText(`${isOn ? '' : 'Turned off: '}${words.join(', ')} (${place})`),
    comment: comment ? showText(comment) : null,
    madeBy: comment === fleetComment ? 'fleet' : 'other',
    isUnused: false,
    problem: null,
    form: null,
  };
}

function findRuleProblem(rule: UfwRule): string | null {
  if (rule.comment === fleetComment) return "Fleet's setup needs this rule";
  if (rule.interface_in === tailnetInterface && isLettingIn(rule)) return 'You and Fleet get in with this rule';
  return null;
}

function showUfwRules(rules: UfwRule[], listening: Listening[] | null, published: Published | null): ShownRule[] {
  const inUse = [...(listening ?? []), ...(published?.containers ?? []), ...(published?.services ?? [])];
  return groupRules(rules).map(({ mark, rules: group }) => {
    const [rule] = group as [UfwRule, ...UfwRule[]];
    const isAboutPort = rule.direction === 'in' && rule.to_port !== 'any' && isLettingIn(rule);
    const isUsed = inUse.some(
      ({ protocol, port }) => (rule.protocol === 'any' || rule.protocol === protocol) && fitsPort(rule, port),
    );
    return {
      mark,
      text: showText(describeInWords(group)),
      comment: rule.comment ? showText(rule.comment) : null,
      madeBy: rule.comment === fleetComment ? 'fleet' : rule.comment === ownerComment ? 'owner' : 'other',
      isUnused: listening !== null && isAboutPort && !isUsed,
      problem: findRuleProblem(rule),
      form: toOwnerRule(rule),
    };
  });
}

interface Outside {
  /** Such as `tcp/8080`. */
  answered: ReadonlySet<string>;
  unexpected: ReadonlySet<string>;
  /** Every public address was tried. */
  isComplete: boolean;
}

/** What the last look from outside saw. */
function readOutside(database: Reader, machineId: string): Outside {
  const rows = database
    .select()
    .from(checkResult)
    .where(and(eq(checkResult.machineId, machineId), inArray(checkResult.checkKey, outsideChecks)))
    .all();
  const portOf = ({ id }: { id: string }) => subjectOf(id)?.replace(/^port:/, '') ?? '';
  const actual = rows.map(readActual);
  return {
    answered: new Set(actual.flatMap(({ items }) => items.filter(({ answeredAt }) => answeredAt?.length).map(portOf))),
    unexpected: new Set(
      rows.flatMap(({ differences }) => (differences ?? []).filter(({ answeredAt }) => answeredAt?.length).map(portOf)),
    ),
    isComplete:
      rows.length === outsideChecks.length &&
      actual.every(({ problem, notChecked }) => problem === null && notChecked === null),
  };
}

interface PortSources {
  isOff: boolean;
  findPlaces: (entry: Listening) => { isForEverybody: boolean; places: string[] } | null;
  outside: Outside;
}

function showPorts(
  listening: Listening[],
  published: Published | null,
  { isOff, findPlaces, outside }: PortSources,
): ShownPort[] {
  const containerPorts = [
    ...(published?.containers ?? []).map((entry) => ({ ...entry, name: `Container ${entry.container}` })),
    ...(published?.services ?? []).map((entry) => ({ ...entry, name: `Service ${entry.service}` })),
  ];
  const shown = new Map<string, ShownPort>();
  for (const entry of listening) {
    const { protocol, port, scope } = entry;
    const container = containerPorts.find((other) => other.protocol === protocol && other.port === port);
    const isDocker = Boolean(container) && entry.processes.every(({ executable }) => executable?.endsWith(dockerProxy));
    const names = entry.processes.map(({ executable, program }) => executable ?? program ?? '').filter(Boolean);
    const program = isDocker ? (container?.name ?? '') : [...new Set(names)].join(', ') || 'Unknown';
    const place = places[scope] ?? 'A public address';
    const key = [protocol, port, program, place].join(' ');
    const name = `${protocol}/${port}`;
    if (shown.has(key)) continue;
    shown.set(key, {
      key,
      protocol: showText(protocol.toUpperCase()),
      port,
      program: showText(program),
      place,
      ...describeAllowed(entry, isDocker, isOff, findPlaces),
      answered: findAnswer(entry, outside),
      isUnexpected: scope !== 'loopback' && outside.unexpected.has(name),
    });
  }
  return [...shown.values()].sort((first, second) => first.port - second.port || first.key.localeCompare(second.key));
}

function findAnswer({ protocol, port, scope }: Listening, { answered, isComplete }: Outside): ShownPort['answered'] {
  if (scope === 'loopback') return 'no';
  if (answered.has(`${protocol}/${port}`)) return 'yes';
  // Only TCP is tried, because UDP gives no sign of life by itself.
  return protocol === 'tcp' && isComplete ? 'no' : 'not_checked';
}

function describeAllowed(
  entry: Listening,
  isDocker: boolean,
  isOff: boolean,
  findPlaces: PortSources['findPlaces'],
): Pick<ShownPort, 'allowed' | 'isOpenToEverybody'> {
  if (entry.scope === 'loopback') return { allowed: 'No one from outside', isOpenToEverybody: false };
  if (isOff) return { allowed: 'Everyone, because the firewall is off', isOpenToEverybody: true };
  // Docker sends these past the rules of UFW.
  if (isDocker) return { allowed: 'Depends on the Docker rules', isOpenToEverybody: false };
  const found = findPlaces(entry);
  if (!found) return { allowed: 'See the rules', isOpenToEverybody: false };
  if (found.isForEverybody) return { allowed: 'Everyone', isOpenToEverybody: true };
  const names = [...new Set(found.places)].map(showText);
  return { allowed: names.length > 0 ? `Only ${names.join(', ')}` : 'No one', isOpenToEverybody: false };
}
