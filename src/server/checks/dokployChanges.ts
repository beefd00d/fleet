import { addressFamilies, readAuditCheck, type CheckKey } from '../../shared';
import { readRegistration } from '../dokploy/registration';
import type { Reader } from '../database/connection';
import { mayAnswerOnWebPorts } from '../firewall/fleetRules';
import { describeOutsidePort, dokployTraefik, isOfficialTraefik } from './judges/exposure';
import type { Subject } from './observation';

const traefik = `container ${dokployTraefik}`;
const daemon = '/usr/bin/dockerd';

const webPorts = [80, 443];

/** The web ports that Traefik of Dokploy holds now. When something else has one, or nobody can tell, it is not in the list. */
function listPortsOfTraefik({ audit }: Subject): number[] {
  const answer = 'sections' in audit ? readAuditCheck(audit, 'exposure.container_ports') : null;
  const containers = answer && 'value' in answer ? answer.value.containers : [];
  return webPorts.filter((web) =>
    containers.some(
      ({ container, image, protocol, port, container_port: inside }) =>
        container === dokployTraefik &&
        isOfficialTraefik(image) &&
        protocol === 'tcp' &&
        port === web &&
        inside === web,
    ),
  );
}

/** What a machine gets when it becomes a server of Dokploy, as the checks write it. Nothing when it is none. */
export function listDokployChanges(
  database: Reader,
  subject: Subject,
): { key: CheckKey; values: ReadonlySet<string> }[] {
  const { machine, adminUser } = subject;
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
    {
      key: 'exposure_from_outside',
      // Elsewhere the firewall keeps these ports closed, so an answer is not the work of Fleet.
      values: new Set(
        mayAnswerOnWebPorts(database, machine)
          ? listPortsOfTraefik(subject).flatMap((port) =>
              addressFamilies.map((family) => describeOutsidePort(port, family)),
            )
          : [],
      ),
    },
  ];
}
