import { addressFamilyLabels, checkDefinitions, listPorts, type CheckDifference, type CheckKey } from '../../shared';
import type { PublicSshHistory } from '../ssh/publicSshHistory';
import { isAboutOpenSsh, isSetupOpening } from './breakIn';
import { describeNeverClosed, describeSource, sshListensOn } from './judges/ssh';
import { openToInternet } from './observation';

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

/** What the owner unticked in a review was there already, so it is not new. Every check with a list has one. */
const rejectedTitles: Partial<Record<CheckKey, string>> = {
  ssh_keys: 'There is an SSH key that you said is not expected',
  firewall_rules: 'The firewall has something that you said is not expected',
  exposure_from_outside: 'A port that you said is not expected responds from outside',
  exposure_programs: 'A program that you said is not expected listens on a public address',
  exposure_containers: 'A container port that you said is not expected is public',
  accounts_logins: 'A user that you said is not expected can log in',
  accounts_sudo: 'There is a way to become root that you said is not expected',
};
/** What is in such a list, for a review in which something was unticked. */
export const reviewedLists: Partial<Record<CheckKey, string>> = {
  ssh_keys: 'SSH keys',
  firewall_rules: 'firewall rules',
  exposure_from_outside: 'ports that respond from outside',
  exposure_programs: 'programs that listen on a public address',
  exposure_containers: 'public container ports',
  accounts_logins: 'users who can log in',
  accounts_sudo: 'ways to become root',
};
const isAsRejected = ({ isRejected, hasChangedSinceReview }: FoundValue) =>
  Boolean(isRejected) && !hasChangedSinceReview;

const neverClosed = 'Public SSH was never closed';
type FoundValue = Pick<CheckDifference, 'id' | 'actual' | 'isRejected' | 'hasChangedSinceReview'>;
const isNeverClosed = (key: CheckKey, history: PublicSshHistory, differences: readonly FoundValue[]) =>
  history === 'never_closed' && differences.some((difference) => isSetupOpening({ key, ...difference }));
/** Of all that the check found. */
export const titleOfFinding = (key: CheckKey, history: PublicSshHistory, differences: readonly FoundValue[]): string =>
  isNeverClosed(key, history, differences)
    ? neverClosed
    : ((differences.length > 0 && differences.every(isAsRejected) ? rejectedTitles[key] : undefined) ??
      checkDefinitions[key].problemTitle);

/** One line for the owner, with the findings that it stands for. */
export interface FindingLine<Difference> {
  text: string;
  differences: Difference[];
}

/** In the words of the title. */
export const sayFromOutside = (key: CheckKey, text: string) =>
  key === 'exposure_from_outside' ? text.replace(' answers from outside ', ' responds from outside ') : text;

type Finding = FoundValue & Pick<CheckDifference, 'expected' | 'isIpv6Untested'>;

/**
 * What is wrong, as a statement. The saved values are compared with the next check, so they never change: only this text is made from them.
 * All ports of public SSH are one line. Those that were never closed are one of their own, because nobody knows that of the others.
 */
export function describeFindings<Difference extends Finding>(
  key: CheckKey,
  differences: readonly Difference[],
  history: PublicSshHistory,
): FindingLine<Difference>[] {
  const title = titleOfFinding(key, history, differences);
  if (isNeverClosed(key, history, differences)) {
    const others = differences.filter((difference) => !isSetupOpening({ key, ...difference }));
    if (others.length > 0) {
      const ofSetup = differences.filter((difference) => !others.includes(difference));
      return [...describeFindings(key, ofSetup, history), ...describeFindings(key, others, history)];
    }
  }
  if (key === 'ssh_public_ports' && differences.length > 0) {
    const openings = differences.map(({ actual }) => readOpenings(actual));
    if (openings.every((found) => found !== null)) {
      const ports = describeOpenings(openings.flat(), title === neverClosed);
      const untested = differences.some(({ isIpv6Untested }) => isIpv6Untested) ? `. ${ipv6Untested}` : '';
      return [{ text: `${title}: ${shorten(ports)}${untested}`, differences: [...differences] }];
    }
  }
  return differences.map((difference) => {
    const isOfSshServer = key === 'ssh_listening' && difference.actual?.startsWith(sshListensOn);
    const text = sayFromOutside(key, describeDifference(difference));
    const reason =
      history === 'never_closed' && isAboutOpenSsh({ key, ...difference }) ? ', and public SSH was never closed' : '';
    return {
      text: isOfSshServer
        ? text.replace(sshListensOn, 'SSH also listens on port ') + reason
        : `${titleOfFinding(key, history, [difference])}: ${text}`,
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
    differences: readonly FoundValue[] | null;
    machine: Parameters<typeof describeNeverClosed>[0];
  },
): string | null => (isNeverClosed(key, history, differences ?? []) ? `${describeNeverClosed(machine)}.` : null);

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
    : actual && sayFromOutside(key, actual);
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
