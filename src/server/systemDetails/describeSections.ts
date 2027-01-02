import { identifySystem } from '../updatesOfMachines/systemSupport';
import {
  parseAudit,
  readAuditCheck,
  type AuditAnswer,
  type AuditCheckName,
  type AuditValue,
  type DiskSection,
  type FilesystemSection,
  type SystemSection,
} from '../../shared';
import type {
  ContainerItem,
  ContainerPortItem,
  DockerRuleItem,
  ListeningItem,
  OtherFirewallItem,
  PublishedPort,
  SshKeyItem,
} from './items';

/** What one reading says about one part of a section. */
export type PartAnswer =
  /** With `problems`, something can be missing in it: any item of a list, or only those for which `canMiss` is true. */
  | { value: unknown; problems?: string[]; canMiss?: (item: object) => boolean }
  /** The machine could not tell, so what is known stays. */
  | { reason: string }
  /** The machine has none, and a page needs no word about it. */
  | { isAbsent: true };

/** A part that is not here was not looked for, as by an older fleet-audit. */
export type SectionAnswers = Partial<Record<SystemSection, Record<string, PartAnswer | undefined>>>;

const kilobytesPerMegabyte = 1024;
// Ports that Linux gives to a program that asks for any.
const firstChancePort = 32_768;
const lastChancePort = 60_999;
/** One end of the cable to a container or guest. Each start makes a new one, often with another name. */
const cableInterface = /^(veth|tap|fwbr|fwpr|fwln|vnet)/;
/** `br-fleet-worker` is the bridge of Fleet's own worker, with the name that `compose.yaml` gives it. */
const dockerInterface = /^(docker\d+|docker_gwbridge|br-[0-9a-f]{12}|br-fleet-worker)$/;
/** Docker names a volume so when nobody gave it a name. */
const namelessVolume = /^[0-9a-f]{64}$/;
const namelessVolumeText = 'a volume without a name';
const familyNames = { ipv4: 'IPv4', ipv6: 'IPv6' } as const;
const families = ['ipv4', 'ipv6'] as const;

export const isDockerInterface = (name: string) => dockerInterface.test(name);
/** Whether Linux gives such a port to a program that asks for any. */
export const isChancePort = (port: number) => port >= firstChancePort && port <= lastChancePort;
const byText = (first: unknown, second: unknown) => (JSON.stringify(first) < JSON.stringify(second) ? -1 : 1);

function answerWith<Value>(
  answer: AuditAnswer<Value>,
  describe: (value: Value) => unknown,
  whenAbsent?: unknown,
): PartAnswer | undefined {
  switch (answer.status) {
    case 'known':
      return { value: describe(answer.value) };
    case 'partial':
      return { value: describe(answer.value), problems: answer.problems };
    case 'unknown':
      return { reason: answer.reason };
    case 'absent':
      return whenAbsent === undefined ? { isAbsent: true } : { value: whenAbsent };
    default:
      return undefined;
  }
}

/**
 * The sections of the system details in an audit, without what changes at every restart of Docker or of a program. `storage` is what
 * `describeAudit` made of the disks and filesystems, which the tab Disks uses too.
 */
export function describeSections(
  answer: unknown,
  storage: { disks: DiskSection | null; filesystems: FilesystemSection | null },
): SectionAnswers {
  const audit = parseAudit(answer);
  if (!audit) return {};
  const read = <Name extends AuditCheckName>(
    name: Name,
    describe: (value: AuditValue<Name>) => unknown,
    whenAbsent?: unknown,
  ) => answerWith(readAuditCheck(audit, name), describe, whenAbsent);
  const list = <Name extends AuditCheckName>(name: Name, describe: (value: AuditValue<Name>) => unknown) =>
    read(name, describe, []);
  /** Null when the value was thrown away because a part of it was missing. */
  const stored = (name: AuditCheckName, value: unknown): PartAnswer | undefined => {
    if (value !== undefined) return { value };
    const found = readAuditCheck(audit, name);
    if (found.status === 'partial') return { reason: found.problems.join('. ') || 'only a part of it could be read' };
    return found.status === 'unknown' ? { reason: found.reason } : undefined;
  };

  return {
    system: {
      hostname: read('system.hostname', ({ running }) => running),
      operatingSystem: read('system.operating_system', ({ name }) => name),
      release: read('system.operating_system', () => identifySystem(audit)),
      kernel: read('system.kernel', ({ release }) => release),
      architecture: read('system.kernel', ({ architecture }) => architecture),
      virtualization: read('system.virtualization', ({ type }) => type),
      timezone: read('system.timezone', ({ name }) => name),
      lastStartAt: read('system.last_start', ({ started_at: startedAt }) => startedAt),
    },
    hardware: {
      cpuModel: read('hardware.processor', ({ model }) => model),
      sockets: read('hardware.processor', ({ sockets }) => sockets),
      cores: read('hardware.processor', ({ cores }) => cores),
      threads: read('hardware.processor', ({ threads }) => threads),
      ramMb: read('hardware.memory', ({ total_kilobytes: total }) => Math.round(total / kilobytesPerMegabyte)),
      swapMb: read('hardware.memory', ({ swap_kilobytes: swap }) => Math.round(swap / kilobytesPerMegabyte)),
      maker: read('hardware.maker', ({ maker }) => maker),
      model: read('hardware.maker', ({ model }) => model),
      serial: read('hardware.maker', ({ serial }) => serial),
      biosVersion: read('hardware.maker', ({ bios_version: version }) => version),
    },
    disks: {
      disks: stored('hardware.disks', storage.disks?.disks),
      groups: stored('hardware.disk_groups', storage.disks?.groups),
    },
    filesystems: { filesystems: stored('hardware.filesystems', storage.filesystems?.filesystems) },
    network: {
      interfaces: list('network.interfaces', (interfaces) =>
        interfaces
          .filter(({ name }) => !cableInterface.test(name))
          .map(({ name, hardware_address: hardwareAddress, is_up: isUp, megabits_per_second: speed }) =>
            isDockerInterface(name)
              ? { name, hardwareAddress: null, isUp: null, megabitsPerSecond: null }
              : { name, hardwareAddress, isUp, megabitsPerSecond: speed },
          ),
      ),
      addresses: list('network.addresses', (addresses) =>
        addresses
          .filter(({ interface: name }) => !cableInterface.test(name))
          .map(({ interface: name, family, address, prefix_length: prefixLength, scope }) => ({
            interface: name,
            family,
            address,
            prefixLength,
            scope,
          })),
      ),
      routes: list('network.routes', (routes) =>
        routes
          .filter(({ interface: name }) => !name || !cableInterface.test(name))
          .map(({ family, destination, gateway, interface: name }) => ({
            family,
            destination,
            gateway,
            interface: name,
          })),
      ),
      dnsServers: list('network.dns_servers', (servers) =>
        servers.map(({ address, interface: name }) => ({ address, interface: name })),
      ),
    },
    firewall: {
      isActiveIpv4: read('firewall.ufw_loaded', ({ ipv4 }) => ipv4?.active ?? null, false),
      isActiveIpv6: read('firewall.ufw_loaded', ({ ipv6 }) => ipv6?.active ?? null, false),
      startsAtBoot: read('firewall.ufw_settings', ({ starts_at_boot: startsAtBoot }) => startsAtBoot),
      logging: read('firewall.ufw_settings', ({ logging }) => logging),
      incoming: read('firewall.ufw_settings', ({ default_policies: { incoming } }) => incoming),
      outgoing: read('firewall.ufw_settings', ({ default_policies: { outgoing } }) => outgoing),
      routed: read('firewall.ufw_settings', ({ default_policies: { routed } }) => routed),
      rules: list('firewall.ufw_rules', ({ rules }) =>
        rules.map((rule) => ({
          family: rule.family,
          action: rule.action,
          direction: rule.direction,
          protocol: rule.protocol,
          to: rule.to_address,
          toPort: rule.to_application ?? rule.to_port,
          from: rule.from_address,
          fromPort: rule.from_application ?? rule.from_port,
          interfaceIn: rule.interface_in,
          interfaceOut: rule.interface_out,
          log: rule.log,
          comment: rule.comment,
        })),
      ),
      dockerRules: list('firewall.docker_rules', describeDockerRules),
      others: list('firewall.other_firewalls', describeOtherFirewalls),
      nodeIsOn: read('proxmox.firewall', ({ is_on: isOn }) => isOn),
      nodePolicyIn: read('proxmox.firewall', ({ policy_in: policy }) => policy),
      nodePolicyOut: read('proxmox.firewall', ({ policy_out: policy }) => policy),
      nodeRules: list('proxmox.firewall', ({ rules }) =>
        rules.map((rule) => ({
          level: rule.level,
          owner: rule.owner,
          direction: rule.direction,
          action: rule.action,
          isEnabled: rule.enabled,
          protocol: rule.protocol,
          source: rule.source,
          destination: rule.destination,
          sourcePort: rule.source_port,
          destinationPort: rule.destination_port,
          interface: rule.interface,
          comment: rule.comment,
        })),
      ),
    },
    open_ports: {
      listening: list('exposure.listening', describeListening),
      containerPorts: withStoppedContainers(
        readAuditCheck(audit, 'containers.containers'),
        list('exposure.container_ports', ({ containers }) =>
          describeContainerPorts(containers, readAuditCheck(audit, 'containers.containers')),
        ),
      ),
      servicePorts: list('exposure.container_ports', ({ services }) =>
        services.map(({ service, protocol, port, container_port: containerPort, mode }) => ({
          service,
          protocol,
          port,
          containerPort,
          mode,
        })),
      ),
    },
    accounts: {
      users: list('accounts.login_users', (users) =>
        users.map(({ name, user_id: userId, group_id: groupId, home, shell, password }) => ({
          name,
          userId,
          groupId,
          home,
          shell,
          password,
        })),
      ),
      adminGroups: list('accounts.admin_groups', (groups) =>
        Object.entries(groups).map(([group, members]) => ({ group, members: members.toSorted() })),
      ),
      sudoRules: list('accounts.sudo_rules', (rules) =>
        rules.map(({ file, text, without_password: isWithoutPassword }) => ({ file, text, isWithoutPassword })),
      ),
      sshKeys: list('ssh.authorized_keys', (files) =>
        files.flatMap(({ user, path, keys }) =>
          keys.map(({ type, fingerprint, comment, options }): SshKeyItem => ({
            user,
            path,
            type,
            fingerprint,
            comment,
            options,
          })),
        ),
      ),
    },
    software: {
      docker: read('software.versions', ({ docker }) => docker),
      tailscale: read('software.versions', ({ tailscale }) => tailscale),
      pulseAgent: read('software.versions', ({ pulse_agent: pulseAgent }) => pulseAgent),
      packages: list('software.packages', (packages) =>
        packages.map(({ name, version, architecture, source }) => ({ name, version, architecture, source })),
      ),
    },
    services_and_schedules: {
      bootServices: list('schedules.boot_services', (services) =>
        services.map(({ unit, description }) => ({ unit, description })),
      ),
      timers: list('schedules.timers', (timers) =>
        timers.map(({ unit, starts, next_run_at: nextRunAt, last_run_at: lastRunAt }) => ({
          unit,
          starts,
          now: { nextRunAt, lastRunAt },
        })),
      ),
      cronJobs: list('schedules.cron_jobs', (jobs) =>
        jobs.map(({ file, user, schedule, command }) => ({ file, user, schedule, command })),
      ),
    },
    containers: { containers: list('containers.containers', describeContainers) },
  };
}

function describeDockerRules(rules: AuditValue<'firewall.docker_rules'>): DockerRuleItem[] {
  return families.flatMap((family) => {
    const { in_file: inFile = [], loaded = [] } = rules[family] ?? {};
    return [
      ...inFile.map((rule) => ({ family, rule, isInFile: true })),
      ...loaded.filter((rule) => !inFile.includes(rule)).map((rule) => ({ family, rule, isInFile: false })),
    ];
  });
}

function describeOtherFirewalls(found: AuditValue<'firewall.other_firewalls'>): OtherFirewallItem[] {
  return [
    ...found.services.map(({ unit }) => ({ kind: 'Service', text: unit })),
    ...found.nftables_tables.map((text) => ({ kind: 'nftables table', text })),
    ...found.legacy_iptables_tables.map((text) => ({ kind: 'Old iptables table', text })),
    ...families.flatMap((family) =>
      (found.rules[family] ?? []).map(({ table, rule }) => ({
        kind: `${familyNames[family]} rule`,
        text: `${table}: ${rule}`,
      })),
    ),
  ];
}

/**
 * A program that asks for any port has another one after each start. containerd does so on the machine's own address and tailscaled on the
 * tailnet. A listening TCP port that others can reach keeps its number, because there it matters, and so does UDP without a program, which
 * is the kernel: WireGuard has its usual port in this range.
 */
const isGivenByChance = ({ protocol, port, scope, processes }: AuditValue<'exposure.listening'>[number]) =>
  isChancePort(port) &&
  processes.some(({ program }) => program) &&
  (protocol === 'udp' || scope === 'loopback' || scope === 'tailnet');

/** The program with which Docker passes a published port on. The port is among those of the containers already. */
const isDockerProxy = ({ processes }: AuditValue<'exposure.listening'>[number]) =>
  processes.length > 0 &&
  processes.every(
    ({ executable, user, unit }) =>
      executable?.startsWith('/usr/') &&
      executable.endsWith('/docker-proxy') &&
      user === 'root' &&
      unit === 'docker.service',
  );

/**
 * Docker lists no ports of a container that does not run. While Docker restarts, that must not look as if they were closed for good, so
 * those of a container count as unread as long as it is down and Docker should start it by itself. Docker does not do that for
 * `on-failure` when it starts.
 */
function withStoppedContainers(
  containers: AuditAnswer<AuditValue<'containers.containers'>>,
  ports: PartAnswer | undefined,
): PartAnswer | undefined {
  if (!ports || !('value' in ports)) return ports;
  // Without them nobody knows which ports the owner chose, or which containers are down.
  if (containers.status === 'unknown') return { reason: `The containers could not be read: ${containers.reason}` };
  const problems = [...(ports.problems ?? [])];
  if (containers.status !== 'known' && containers.status !== 'partial') return ports;
  const stopped = new Set(
    describeContainers(containers.value)
      .filter(
        ({ now, restartPolicy, isSwarmService }) =>
          now?.state !== 'running' &&
          (isSwarmService || restartPolicy === 'always' || restartPolicy === 'unless-stopped'),
      )
      .map(({ name }) => name),
  );
  if (stopped.size > 0) problems.push(`These containers are not running: ${[...stopped].toSorted().join(', ')}`);
  if (containers.status === 'partial') return { ...ports, problems: [...problems, ...containers.problems] };
  if (stopped.size === 0) return ports;
  const isOfStopped = (item: object) => stopped.has((item as ContainerPortItem).container);
  return { ...ports, problems, ...(!ports.problems && { canMiss: isOfStopped }) };
}

const portKey = (container: string, port: { protocol: string; port: number | null; container_port: number }) =>
  JSON.stringify([container, port.protocol, port.port, port.container_port]);

/** The list of the ports does not say who chose the number of one, but that of the containers does. */
function describeContainerPorts(
  ports: AuditValue<'exposure.container_ports'>['containers'],
  containers: AuditAnswer<AuditValue<'containers.containers'>>,
): ContainerPortItem[] {
  const listed = containers.status === 'known' || containers.status === 'partial' ? containers.value : [];
  const nameOf = (container: (typeof listed)[number]) => container.swarm_service ?? container.name;
  const names = new Set(listed.map(nameOf));
  const asked = new Set(
    listed.flatMap((container) =>
      container.ports
        .filter((port) => typeof port.requested_port === 'number')
        .map((port) => portKey(nameOf(container), port)),
    ),
  );
  return ports
    .filter(
      // Nobody can tell who chose these. The list counts as incomplete then, so what is known of them stays.
      ({ container, port }) => containers.status !== 'partial' || names.has(container) || !isChancePort(port),
    )
    .map(({ container, scope, ...port }) => {
      const requested = asked.has(portKey(container, port)) ? port.port : null;
      const published = describePort({ ...port, requested_port: requested });
      return { container, ...published, scope, ...(published.isChosenByDocker && { now: { port: port.port } }) };
    });
}

function describeListening(sockets: AuditValue<'exposure.listening'>): ListeningItem[] {
  const found = new Map<string, ListeningItem>();
  for (const socket of sockets) {
    if (isDockerProxy(socket)) continue;
    const { protocol, address, interface: name, port, scope, processes } = socket;
    const programs = [
      ...new Map(
        processes.map(({ program = null, user = null, unit = null }) => {
          const item = { program, user, unit };
          return [JSON.stringify(item), item];
        }),
      ).values(),
    ].toSorted(byText);
    const byChance = isGivenByChance(socket);
    const item = { protocol, address, interface: name, port: byChance ? null : port, scope, programs };
    const key = JSON.stringify(item);
    const ports = byChance ? [...(found.get(key)?.now?.ports ?? []), port].toSorted((one, other) => one - other) : null;
    found.set(key, { ...item, ...(ports && { now: { ports } }) });
  }
  return [...found.values()];
}

function describePort({
  protocol,
  address,
  port,
  requested_port: requestedPort = null,
  container_port: containerPort,
}: {
  protocol: string;
  address: string | null;
  port: number | null;
  /** Missing from an older fleet-audit. */
  requested_port?: number | null | undefined;
  container_port: number;
}): PublishedPort {
  return port !== null && requestedPort === null && isChancePort(port)
    ? { protocol, address, port: null, containerPort, isChosenByDocker: true }
    : { protocol, address, port, containerPort };
}

function describeContainers(containers: AuditValue<'containers.containers'>): ContainerItem[] {
  const found = new Map<string, ContainerItem>();
  for (const container of containers) {
    const name = container.swarm_service ?? container.name;
    const item: ContainerItem = {
      name,
      image: container.image,
      imageId: container.image_id,
      restartPolicy: container.restart_policy,
      ports: container.ports.map(describePort).toSorted(byText),
      volumes: container.volumes
        .map(({ source, target, is_read_only: isReadOnly }) => ({
          source: namelessVolume.test(source) ? namelessVolumeText : source,
          target,
          isReadOnly,
        }))
        .toSorted(byText),
      networks: container.networks.toSorted(),
      environmentNames: container.environment_names.toSorted(),
      composeProject: container.compose_project,
      isSwarmService: container.swarm_service !== null,
      now: { state: container.state },
    };
    const known = found.get(name);
    // Swarm keeps the last stopped containers of a service, with the images of before. The running one counts.
    const isBetter = !known || rankContainer(item) < rankContainer(known);
    if (isBetter) found.set(name, item);
  }
  return [...found.values()];
}

/** The order must not depend on that of Docker, which is another one after each restart. */
const rankContainer = ({ now, imageId }: ContainerItem) => `${now?.state === 'running' ? 0 : 1} ${imageId}`;
