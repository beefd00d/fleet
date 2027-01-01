import type { Reader } from '../database/connection';
import type { AccessSettings } from '../integrations/sealedAccess';
import { logServerAccess, readLogServers } from './logServers';

/** What the installer needs on the central machine, which Fleet never changes itself. `bootstrap/remote/logs.sh` reads these lines. */
export function describeLogDelivery(database: Reader, settings: AccessSettings): string[] {
  const servers = readLogServers(database);
  if (!servers) throw new Error('This version of Fleet cannot read its list of log servers');
  if (servers.length === 0) throw new Error('There is no log server yet');
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') throw new Error('The tokens of the log servers cannot be opened');
  return [
    ...servers.map(({ address, port }) => `server http://${address}:${port}`),
    `token ${saved.access.writeToken}`,
  ];
}
