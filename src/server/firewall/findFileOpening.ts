import type { AuditValue, UfwRule } from '../../shared';
import { compareWaysIn, isNetwork, type MachineOfRules } from './compareWaysIn';
import { mayBelongTo } from './loadedRules';
import { everywhereOf, isLettingIn } from './rules';

export type Opening = AuditValue<'firewall.ssh_openings'>[number];

/** How `fleet-audit` ends an opening that is only in the files. */
const laterMark = 'loaded at the next start';
/** UFW loads these two files with many a change of a rule. The others only with a reload, or at a start. */
const fromRuleFiles = new RegExp(`\\(in [^()]*/etc/ufw/user6?\\.rules[^()]*, ${laterMark}\\)$`);
const isInRuleChain = (line: string) => /-A ufw6?-user-input /.test(line);

export const isLoadedLater = ({ rule }: Opening) => rule.includes(laterMark);

const readPorts = ({ ports }: Opening): number[] =>
  Array.isArray(ports) ? ports.filter((port) => typeof port === 'number') : [];

const toRules = ({ family, source }: Opening, ports: readonly number[]): UfwRule[] =>
  ports.map((port) => ({
    family,
    action: 'allow',
    direction: 'in',
    protocol: 'tcp',
    to_address: everywhereOf[family],
    to_port: String(port),
    to_application: null,
    from_address: source !== null && isNetwork(source) ? source : everywhereOf[family],
    from_port: 'any',
    from_application: null,
    interface_in: null,
    interface_out: null,
    log: null,
    comment: '',
  }));

/**
 * What opens SSH once UFW loads its two files of rules, and that no rule of UFW explains, or null. UFW writes only the file of the address
 * family that it changes, and then loads both. So a line that somebody put into the other file is loaded with it. Nobody knows the place of
 * such a line among the rules, so it counts as the first one. `fleet-firewall-rules` judges the same way on the machine, and both have the
 * cases in `bootstrap/roles/firewall_rules/tests/loading.json` as their test.
 */
export function findFileOpening(
  openings: readonly Opening[],
  {
    loaded,
    before,
    after,
    takenAway,
  }: Record<'loaded' | 'before' | 'after', readonly UfwRule[]> & {
    /** Those whose lines are out of the files before UFW loads them. */
    takenAway: readonly UfwRule[];
  },
  machine: MachineOfRules,
): Opening | null {
  const isExplained = ({ family, rule: line }: Opening, rules: readonly UfwRule[]) =>
    rules.some((rule) => isLettingIn(rule) && mayBelongTo(rule, family, line));
  const counts = (opening: Opening) =>
    isLoadedLater(opening)
      ? fromRuleFiles.test(opening.rule) && !isExplained(opening, takenAway)
      : isInRuleChain(opening.rule) && !isExplained(opening, before);
  const opens = (opening: Opening) => {
    const own = readPorts(opening);
    const sshPorts = [...new Set([...machine.sshPorts, ...own])];
    const line = toRules(opening, own.length > 0 ? own : sshPorts);
    return compareWaysIn(loaded, [...line, ...after], { ...machine, sshPorts })?.kind === 'opened';
  };
  return openings.find((opening) => counts(opening) && opens(opening)) ?? null;
}
