import { checkDefinitions, defaultSshPort, homePortsCheckKey, type CheckKey } from '../../shared';
import type { PublicSshHistory } from '../ssh/publicSshHistory';
import { portId } from './observation';

interface FoundThing {
  key: CheckKey;
  id: string;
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

/** That SSH is open to the internet, or that it still listens on port 22, which stays so until the lockdown. */
export const isAboutOpenSsh = ({ key, id }: FoundThing) =>
  key === 'ssh_public_ports' || (key === 'ssh_listening' && id === portId('tcp', defaultSshPort));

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
