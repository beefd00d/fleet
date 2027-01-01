import { showText } from '../../server/checks/observation';
import type { WorkerSettings } from '../../server/settings';
import { auditCommand } from '../setUpMachine/detectMachine';

const auditSeconds = 60;
const lockdownFact = '/etc/ansible/facts.d/fleet_lockdown.fact';

/**
 * For a script on a machine: sets `opening` to what would let the internet in to SSH, or to why nobody can tell. Empty when nothing would, and
 * on a machine whose public SSH is open. Asked at the last moment, because anybody can write into the files of UFW after a check.
 */
export const readOpening = (settings: WorkerSettings, when: 'load' | 'start') => `
opening=
if grep -qs '"locked_down": *true' ${lockdownFact}; then
  opening=$(timeout ${auditSeconds} ${auditCommand(settings, ` --ssh-after-${when}`)}) || true
  if [ -z "$opening" ]; then opening='unknown fleet-audit gave no answer'; fi
  if [ "$opening" = closed ]; then opening=; fi
fi
`;

/** `opening` as that script left it. */
export function describeOpening(opening: string): string {
  const [kind, ...words] = opening.split(' ');
  const text = showText(words.join(' '));
  return kind === 'open'
    ? `that would open SSH to the internet: ${text}. Take it out of its file first`
    : `Fleet cannot tell whether that opens SSH: ${text}`;
}
