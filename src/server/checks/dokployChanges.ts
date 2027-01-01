import type { CheckKey } from '../../shared';
import { readRegistration } from '../dokploy/registration';
import type { Reader } from '../database/connection';
import type { Subject } from './observation';

const traefik = 'container dokploy-traefik';
const daemon = '/usr/bin/dockerd';

/** What a machine gets when it becomes a server of Dokploy, as the checks write it. Nothing when it is none. */
export function listDokployChanges(
  database: Reader,
  { machine, adminUser }: Subject,
): { key: CheckKey; values: ReadonlySet<string> }[] {
  const registration = readRegistration(database, machine.id);
  if (!registration || !adminUser) return [];
  return [
    { key: 'ssh_keys', values: new Set([`${adminUser}: ${registration.loginKey}`]) },
    { key: 'accounts_sudo', values: new Set([`${adminUser} is in the group docker`]) },
    {
      key: 'exposure_containers',
      values: new Set([
        `TCP port 80: ${traefik}, port 80 inside`,
        `TCP port 443: ${traefik}, port 443 inside`,
        `UDP port 443: ${traefik}, port 443 inside`,
      ]),
    },
    {
      key: 'exposure_programs',
      // Docker Swarm. The kernel itself answers on 4789.
      values: new Set([
        `TCP port 2377: ${daemon}`,
        `TCP port 7946: ${daemon}`,
        `UDP port 7946: ${daemon}`,
        'UDP port 4789: an unknown program',
      ]),
    },
  ];
}
