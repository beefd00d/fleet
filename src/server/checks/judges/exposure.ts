import {
  addressFamilyLabels,
  defaultSshPort,
  fleetSshPort,
  readAuditCheck,
  type AddressFamily,
  type Audit,
  type AuditValue,
} from '../../../shared';
import {
  cannotTellFromOutside,
  Evidence,
  placeOf,
  portId,
  showText,
  type Judge,
  type ObservedItem,
} from '../observation';

/** From here on the system gives ports to programs that ask for any, so the number changes with each start. */
const firstChangingPort = 32_768;
const openScopes = ['any', 'public', 'reserved'];
const dockerProxy = 'docker-proxy';
const timeProgram = { executable: '/usr/lib/systemd/systemd-timesyncd', unit: 'systemd-timesyncd.service' };

/** The container in which Dokploy runs its proxy. */
export const dokployTraefik = 'dokploy-traefik';
export const officialTraefik = /^(docker\.io\/)?(library\/)?traefik([:@]|$)/;
/** Anything can take the name of the container. Docker gives an image only its ID when its tag belongs to another one by now. */
export const isOfficialTraefik = (image: string) => officialTraefik.test(image);
const isOnlyId = (image: string) => /^(sha256:)?[0-9a-f]{12,64}$/.test(image);
/** What this one container may have open is expected by its name, so another program behind the name has to be another finding. */
export const nameContainer = ({ container, image }: { container: string; image: string }) =>
  `container ${showText(container)}${container === dokployTraefik && !isOfficialTraefik(image) ? ', whose image is not known to be Traefik' : ''}`;

type Listening = AuditValue<'exposure.listening'>[number];

const advice = 'If you did not start it, someone may have broken in, so check the machine before you change anything.';

function describeProgram({ processes }: Listening): string {
  // With a socket of systemd the program itself is there only while somebody uses it.
  if (processes.some(({ executable }) => executable?.endsWith('/systemd')))
    return 'systemd, for a program that it starts when asked';
  const names = processes.map(({ executable, program }) => showText(executable ?? program ?? 'an unknown program'));
  return [...new Set(names)].sort().join(' and ') || 'an unknown program';
}

/** Any program can take this name, so its port must also be one that Docker says it published. */
const isDockerProxy = ({ processes }: Listening) =>
  processes.length > 0 && processes.every(({ executable }) => executable?.endsWith(`/${dockerProxy}`));

const isChangingPort = ({ protocol, port }: Listening) => protocol === 'udp' && port >= firstChangingPort;

/**
 * While it waits for the answer of a time server, this program has a port that looks as if it listens there. It serves nobody. Other time
 * programs connect to the server first, and then the port is in no list.
 */
const isAskingForTime = (entry: Listening) =>
  isChangingPort(entry) &&
  entry.processes.length > 0 &&
  entry.processes.every(({ executable, unit }) => executable === timeProgram.executable && unit === timeProgram.unit);

export const judgePrograms: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const listening = evidence.read('exposure.listening') ?? [];
  const sshPorts = new Set((evidence.read('ssh.listening') ?? []).map(({ port }) => port));
  const containers = evidence.readIfPresent('exposure.container_ports');
  // Docker opens a port of its own for each one that a container publishes, and those have a check of their own.
  const published = new Set(
    containers !== null && typeof containers === 'object'
      ? [...containers.containers, ...containers.services].map(({ protocol, port }) => `${protocol} ${port}`)
      : [],
  );
  const items = listening
    .filter(({ scope }) => openScopes.includes(scope))
    .filter((entry) => !(isDockerProxy(entry) && published.has(`${entry.protocol} ${entry.port}`)))
    .filter((entry) => !isAskingForTime(entry))
    // `ssh_listening` knows on which ports SSH may listen.
    .filter(({ protocol, port }) => protocol !== 'tcp' || !sshPorts.has(port))
    .map((entry): ObservedItem => {
      const { protocol, port, processes } = entry;
      const program = describeProgram(entry);
      const isChanging = isChangingPort(entry);
      const shownPort = isChanging ? 'changing' : port;
      const users = [...new Set(processes.flatMap(({ user }) => user ?? []))].map(showText).join(', ');
      return {
        id: portId(protocol, shownPort, program),
        value: `${showText(protocol).toUpperCase()} port ${isChanging ? 'that changes' : port}: ${program}`,
        expected: null,
        severity: 'critical',
        meaning: `This program accepts connections on a public address${users && ` and runs as ${users}`}. The firewall may still block them.`,
        advice,
      };
    });
  return evidence.found(items);
};

const onlyIdMeaning =
  'Docker gives only the ID of an image when its name was not used or now belongs to a newer image. That also happens to a container that nobody changed.';

export const judgeContainers: Judge = (subject) => {
  const evidence = new Evidence(subject);
  const answer = evidence.readIfPresent('exposure.container_ports');
  if (answer === 'absent') return evidence.notThere('exposure.container_ports', answer, 'services_docker');
  if (answer === 'missing') evidence.read('exposure.container_ports');
  const { containers = [], services = [] } = answer && answer !== 'missing' ? answer : {};
  const meaning =
    "Docker publishes this port on all addresses of the machine. Fleet's rules for Docker may still block the internet.";
  const describe = (protocol: string, port: number, inside: number, what: string, image = ''): ObservedItem => ({
    id: portId(protocol, port, what),
    value: `${showText(protocol).toUpperCase()} port ${port}: ${what}, port ${inside} inside`,
    expected: null,
    severity: 'critical',
    meaning: image
      ? `Its image is ${showText(image)}. ${isOnlyId(image) ? `${onlyIdMeaning} ` : ''}${meaning}`
      : meaning,
    advice,
  });
  return evidence.found([
    ...containers
      .filter(({ scope }) => openScopes.includes(scope))
      .map(({ protocol, port, container_port: inside, container, image }) =>
        // Not the image in the value, because every update of a container has another one.
        describe(protocol, port, inside, nameContainer({ container, image }), image),
      ),
    ...services.map(({ protocol, port, container_port: inside, service }) =>
      describe(protocol, port, inside, `service ${showText(service)}`),
    ),
  ]);
};

/** Ports that the machine itself says are in use or allowed for everybody, over TCP. For the look from outside. */
export function listPortsInUse(audit: Audit): number[] {
  const valueOf = <Value>(answer: { status: string } | { status: string; value: Value }) =>
    'value' in answer ? answer.value : undefined;
  const ports = new Set<number>();
  const listening = valueOf<Listening[]>(readAuditCheck(audit, 'exposure.listening')) ?? [];
  listening
    .filter(({ protocol, scope }) => protocol === 'tcp' && openScopes.includes(scope))
    .forEach(({ port }) => ports.add(port));
  const published = valueOf<AuditValue<'exposure.container_ports'>>(readAuditCheck(audit, 'exposure.container_ports'));
  [...(published?.containers ?? []), ...(published?.services ?? [])]
    .filter(({ protocol }) => protocol === 'tcp')
    .forEach(({ port }) => ports.add(port));
  const firewall = valueOf<AuditValue<'firewall.ufw_rules'>>(readAuditCheck(audit, 'firewall.ufw_rules'));
  (firewall?.rules ?? [])
    .filter(
      ({ action, direction, protocol, interface_in: network }) =>
        action !== 'deny' &&
        action !== 'reject' &&
        direction === 'in' &&
        protocol !== 'udp' &&
        network !== 'tailscale0',
    )
    // A range such as 8000:8010 counts with its ends, because the ports in it that are in use are in the list above.
    .flatMap(({ to_port: allowed }) => allowed.split(/[,:]/).map(Number))
    .filter((port) => Number.isInteger(port) && port > 0 && port <= 65_535)
    .forEach((port) => ports.add(port));
  return [...ports].sort((first, second) => first - second);
}

/** The value of such a finding. It is saved and compared, so its words never change. */
export const describeOutsidePort = (port: number, family: AddressFamily) =>
  `Port ${port} answers from outside over ${addressFamilyLabels[family]}`;

export const judgeFromOutside: Judge = (subject) => {
  const { machine, outside, publicAddresses, audit, wasThere } = subject;
  const isWithoutAddress = publicAddresses.length === 0;
  // At home the public IPv4 address belongs to the router. A machine that had an address must not get away by hiding it.
  if (isWithoutAddress && machine.hosting === 'home' && !wasThere('exposure_from_outside')) return null;
  const evidence = new Evidence(subject);
  evidence.problems.push(...outside.problems);
  // Which ports were tried comes from the machine, so without its answer some can be missing.
  if (!('sections' in audit) && !subject.isOnlyFromOutside) evidence.problems.push(audit.problem);
  const listening = 'sections' in audit ? readAuditCheck(audit, 'exposure.listening') : null;
  const programs = listening && 'value' in listening ? listening.value : [];
  const items = outside.answers
    // SSH has a check of its own.
    .filter(
      ({ answer, port, isSsh }) => answer === 'open' && !isSsh && port !== defaultSshPort && port !== fleetSshPort,
    )
    .map((answer): ObservedItem => {
      const { address, port, family } = answer;
      const program = programs.find((entry) => entry.protocol === 'tcp' && entry.port === port);
      const behind = program ? ` On the machine, ${describeProgram(program)} listens there.` : '';
      return {
        id: portId('tcp', port, family),
        value: describeOutsidePort(port, family),
        expected: null,
        severity: 'critical',
        meaning: `Anyone on the internet can reach it, for example at ${address}.${behind}`,
        advice,
        answeredAt: [placeOf(answer)],
      };
    });
  const notChecked = isWithoutAddress ? ['Fleet does not know a public address of this machine'] : outside.notChecked;
  return {
    ...evidence.found(items, notChecked.join('. ') || null),
    isBlind: outside.answers.length === 0,
    cannotTell: cannotTellFromOutside(outside),
  };
};
