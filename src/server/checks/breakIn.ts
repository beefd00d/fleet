import { checkDefinitions, defaultSshPort, fleetSshPort, homePortsCheckKey, type CheckKey } from '../../shared';
import type { PublicSshHistory } from '../ssh/publicSshHistory';
import { openToInternet, portId, subjectOf } from './observation';

interface FoundThing {
  key: CheckKey;
  id: string;
  /** The value of the finding. */
  actual: string | null;
}

/** The sentence for the owner, now and in the messages of 0.3.0. */
export const breakInAdvice = 'Someone may have broken in. Check the machine before you change anything.';
export const breakInSentences: readonly string[] = [
  breakInAdvice,
  'Somebody may have broken in. Look at the machine before you change anything.',
];

/** The key for the setup was put there by Fleet itself, and a port of the home is one of the router. */
const notOfBreakIns: readonly CheckKey[] = ['ssh_setup_key', homePortsCheckKey];
const areasOfBreakIns: readonly string[] = ['ssh', 'accounts', 'exposure'];

const setupSubjects = [defaultSshPort, fleetSshPort, 'any'].map((port) => portId('tcp', port));

/** From the value of a finding about public SSH. */
export const isOpenToInternet = (value: string) =>
  value.split('; ').some((opening) => opening.endsWith(`: ${openToInternet}`));

/** A port that the setup leaves open until the lockdown, and open to the whole internet. */
export const isSetupOpening = ({ key, id, actual }: FoundThing): boolean =>
  key === 'ssh_public_ports' && setupSubjects.includes(subjectOf(id) ?? '') && isOpenToInternet(actual ?? '');

/** The same, or that SSH still listens on port 22, which stays so until the lockdown too. */
export const isAboutOpenSsh = (finding: FoundThing): boolean =>
  isSetupOpening(finding) || (finding.key === 'ssh_listening' && finding.id === portId('tcp', defaultSshPort));

/**
 * Only for what got worse. What was there before Fleet ever looked, or before the first lockdown, is no change. A list counts only once it
 * was reviewed, so whatever is new in it is a change. In doubt it may be a break-in.
 */
export function mayBeBreakIn(
  finding: FoundThing,
  { history, isFirstCheck }: { history: PublicSshHistory; isFirstCheck: boolean },
): boolean {
  const { area, appliesFrom } = checkDefinitions[finding.key];
  if (notOfBreakIns.includes(finding.key) || !areasOfBreakIns.includes(area)) return false;
  if (appliesFrom === 'reviewed') return true;
  if (history === 'never_closed') return !isFirstCheck && !isAboutOpenSsh(finding);
  return history !== 'not_seen' || !isFirstCheck;
}
