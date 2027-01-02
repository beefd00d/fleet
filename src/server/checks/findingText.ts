import { addressFamilyLabels, checkDefinitions, listPorts, type CheckDifference, type CheckKey } from '../../shared';
import type { PublicSshHistory } from '../ssh/publicSshHistory';
import { isAboutOpenSsh } from './breakIn';
import { describeNeverClosed, openToInternet, sshListensOn } from './judges/ssh';

const mostLines = 10;
const longestLine = 300;

/** One line of a list, short enough for a message. */
const shorten = (text: string) => (text.length > longestLine ? `${text.slice(0, longestLine)}…` : text);
export const describeDifference = ({ expected, actual }: Pick<CheckDifference, 'expected' | 'actual'>) =>
  shorten(actual ?? `no longer there: ${expected ?? 'unknown'}`);
export const joinLines = (lines: string[], separator: string) =>
  [...lines.slice(0, mostLines), ...(lines.length > mostLines ? [`and ${lines.length - mostLines} more`] : [])].join(
    separator,
  );

const neverClosed = 'Public SSH was never closed';
export const titleOfFinding = (key: CheckKey, history: PublicSshHistory): string =>
  key === 'ssh_public_ports' && history === 'never_closed' ? neverClosed : checkDefinitions[key].problemTitle;

/** One line for the owner, with the findings that it stands for. */
export interface FindingLine<Difference> {
  text: string;
  differences: Difference[];
}

type Finding = Pick<CheckDifference, 'id' | 'actual' | 'expected' | 'isIpv6Untested'>;

/**
 * What is wrong, as a statement. The saved values are compared with the next check, so they never change: only this text is made from them.
 * All ports of public SSH are one line.
 */
export function describeFindings<Difference extends Finding>(
  key: CheckKey,
  differences: readonly Difference[],
  history: PublicSshHistory,
): FindingLine<Difference>[] {
  const title = titleOfFinding(key, history);
  if (key === 'ssh_public_ports' && differences.length > 0) {
    const openings = differences.map(({ actual }) => readOpenings(actual));
    if (openings.every((found) => found !== null)) {
      const ports = describeOpenings(openings.flat(), history === 'never_closed');
      const untested = differences.some(({ isIpv6Untested }) => isIpv6Untested) ? `. ${ipv6Untested}` : '';
      return [{ text: `${title}: ${shorten(ports)}${untested}`, differences: [...differences] }];
    }
  }
  return differences.map((difference) => {
    const isOfSshServer = key === 'ssh_listening' && difference.actual?.startsWith(sshListensOn);
    const text = describeDifference(difference);
    const reason =
      history === 'never_closed' && isAboutOpenSsh({ key, id: difference.id })
        ? ', and public SSH was never closed'
        : '';
    return {
      text: isOfSshServer ? text.replace(sshListensOn, 'SSH also listens on port ') + reason : `${title}: ${text}`,
      differences: [difference],
    };
  });
}

/** What to do about the findings of a check, when that is the same for all of them. */
export const describeAdvice = (
  key: CheckKey,
  {
    history,
    differences,
    machine,
  }: {
    history: PublicSshHistory;
    differences: readonly unknown[] | null;
    machine: Parameters<typeof describeNeverClosed>[0];
  },
): string | null =>
  key === 'ssh_public_ports' && history === 'never_closed' && differences?.length
    ? `${describeNeverClosed(machine)}.`
    : null;

const ipv6Untested = 'IPv6 was not tested from outside, see Settings > Checks';

interface Opening {
  port: string;
  family: string;
  /** From where, or null for the internet. */
  source: string | null;
}
const openingPattern = /^Port (\d+|any) over (IPv4|IPv6): (.+)$/s;
const sourceStart = 'Open to ';

/** From the value of a finding, which has several when a port is open to several sources. Null for a text in another form. */
function readOpenings(actual: string | null): Opening[] | null {
  const openings: Opening[] = [];
  for (const part of actual?.split('; ') ?? []) {
    const [, port, family, target] = openingPattern.exec(part) ?? [];
    if (!port || !family || !target?.startsWith(sourceStart)) return null;
    openings.push({ port, family, source: target === openToInternet ? null : target.slice(sourceStart.length) });
  }
  // Whoever reads that the internet gets in learns nothing from a smaller opening of the same port.
  const isWide = ({ port, family }: Opening) =>
    openings.some((entry) => entry.source === null && entry.port === port && entry.family === family);
  return openings.length === 0 ? null : openings.filter((entry) => entry.source === null || !isWide(entry));
}

/** The lists of addresses that Proxmox makes for its firewall, by their names in the kernel. */
const managementList = /^ipset PVEFW-\d+-management-v[46]$/;
const describeSource = (source: string) =>
  managementList.test(source) ? "the management addresses of Proxmox's firewall" : source;

const describePorts = (ports: readonly string[]) =>
  ports.includes('any') ? 'every port' : listPorts(ports.map(Number).sort((first, second) => first - second));

/** Such as "ports 22 and 5822 over IPv4 and IPv6". */
function describeOpenings(openings: readonly Opening[], isSentence: boolean): string {
  const sources = [...new Set(openings.map(({ source }) => source))];
  return sources
    .flatMap((source) => {
      const portsOf = (family: string) =>
        describePorts([
          ...new Set(
            openings.filter((entry) => entry.source === source && entry.family === family).map(({ port }) => port),
          ),
        ]);
      const families = Object.values(addressFamilyLabels).filter((family) =>
        openings.some((entry) => entry.source === source && entry.family === family),
      );
      return [...new Set(families.map(portsOf))].map((ports) => {
        const over = families.filter((family) => portsOf(family) === ports).join(' and ');
        const target = source === null ? 'the internet' : describeSource(source);
        if (isSentence) return `${ports} ${ports.startsWith('ports') ? 'are' : 'is'} open to ${target} over ${over}`;
        return source === null ? `${ports} over ${over}` : `${ports} over ${over}, for ${target}`;
      });
    })
    .join('; ');
}

/** `actual` of one finding, in the same words. Null when what was expected is gone. */
export function describeFound(key: CheckKey, { actual }: Pick<CheckDifference, 'actual'>): string | null {
  const openings = key === 'ssh_public_ports' ? readOpenings(actual) : null;
  return openings
    ? openings
        .map(
          ({ port, family, source }) =>
            `Port ${port} over ${family}: ${sourceStart}${source ? describeSource(source) : 'the internet'}`,
        )
        .join('; ')
    : actual;
}

export type CheckEvent = 'Not as expected' | 'As expected again' | 'No longer checked';

/** What is over is named as what it was, because the other ports or users of the check can still be open. */
export const describeEvent = (
  event: CheckEvent,
  key: CheckKey,
  differences: readonly CheckDifference[],
  history: PublicSshHistory,
): string => {
  const lines = describeFindings(key, differences, history).map(({ text }) => text);
  return `${event}${event === 'Not as expected' ? '' : '. Found before'}: ${joinLines(lines, '; ')}`;
};
