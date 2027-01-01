import type { AuditValue, UfwRule } from '../../shared';
import { compareWaysIn, isKnownSource, isNetwork, readNetwork, type MachineOfRules } from './compareWaysIn';
import { mayBelongTo } from './loadedRules';
import { everywhereOf, isLettingIn } from './rules';

export type Opening = AuditValue<'firewall.ssh_openings'>[number];

/** How `fleet-audit` ends an opening that is only in the files. A comment in the rule can hold the same words, but not at the end. */
const onlyInFiles = /\(in ([^()]+), loaded at the next start\)$/;
const isInRuleChain = (line: string) => /-A ufw6?-user-input /.test(line);

/** The files that hold an opening which is not loaded, or null for one that is. */
export const readFilesOf = ({ rule }: Opening): string | null => onlyInFiles.exec(rule)?.[1] ?? null;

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
 * such a line among the rules, so it counts as the first one. The other files count too, because the undo of a machine loads them all, and on
 * the central machine a start does. `fleet-firewall-rules` judges on the machine by what the kernel makes of the files, and both have the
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
    readFilesOf(opening)
      ? !isExplained(opening, takenAway)
      : isInRuleChain(opening.rule) && !isExplained(opening, before);
  const widens = ({ widens: isNew, source }: Opening) => {
    const isKnown = source !== null && isNetwork(source) && isKnownSource(readNetwork(source), machine.homeNetwork);
    return machine.isLocked && isNew === true && !isKnown;
  };
  const opens = (opening: Opening) => {
    const own = readPorts(opening);
    const sshPorts = [...new Set([...machine.sshPorts, ...own])];
    const line = toRules(opening, own.length > 0 ? own : sshPorts);
    return compareWaysIn(loaded, [...line, ...after], { ...machine, sshPorts })?.kind === 'opened' || widens(opening);
  };
  return openings.find((opening) => counts(opening) && opens(opening)) ?? null;
}
