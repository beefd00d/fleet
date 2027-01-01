import {
  addressFamilyLabels,
  addressScopeLabels,
  addressScopes,
  describeDiskKind,
  describeGroupName,
  describeLevel,
  findSupportEnd,
  formatBytes,
  formatMemory,
  type AddressScope,
  type DiskSection,
  type FilesystemSection,
  type StorageVolume,
  type SystemSection,
} from '../../shared';
import { formatMoment } from '../formatMoment';
import type {
  AdminGroupItem,
  BootServiceItem,
  ContainerItem,
  ContainerPortItem,
  CronJobItem,
  DnsServerItem,
  DockerRuleItem,
  FirewallRuleItem,
  InterfaceItem,
  ListeningItem,
  LoginUserItem,
  NetworkAddressItem,
  NodeRuleItem,
  OtherFirewallItem,
  PackageItem,
  PublishedPort,
  RouteItem,
  ServicePortItem,
  SshKeyItem,
  SudoRuleItem,
  SystemRelease,
  TimerItem,
} from './items';

/** Texts by their label. One that is null is not shown. */
export type Facts = Record<string, string | null | undefined>;

/** One value, such as the kernel. */
export interface ValuePart<Value = unknown> {
  kind: 'value';
  title: string;
  /** Null when the machine does not say. */
  text: (value: Value) => string | null;
  /** The value to keep when the new one is no real change. */
  settle?: (value: Value, before: Value) => Value;
}

/** A list, such as the packages. */
export interface ListPart<Item = unknown> {
  kind: 'list';
  title: string;
  /** The order means something, as with rules of a firewall. */
  isOrdered?: boolean;
  /** What stays the same when an item changes. Of two items with the same one, the later has a `copy` number. */
  id: (item: Item) => string;
  name: (item: Item) => string;
  facts: (item: Item) => Facts;
  /** What changes all the time. Only shown for the present. */
  current?: (item: Item) => Facts;
  settle?: (item: Item, before: Item) => Item;
}

export type Part = ValuePart | ListPart;

// A part gets only what `describeSections` stored under its key, which the compiler cannot know.
const value = <Value>(title: string, text: ValuePart<Value>['text'], settle?: ValuePart<Value>['settle']) =>
  ({ kind: 'value', title, text, settle }) as unknown as ValuePart;
const list = <Item>(part: Omit<ListPart<Item>, 'kind'>) => ({ kind: 'list', ...part }) as unknown as ListPart;

const notInstalled = 'Not installed';
const anyText = 'any';
// A clock that is set right moves the moment of the last start by a little.
const ignoredStartMilliseconds = 120_000;
// A new kernel keeps a few megabytes more or less for itself.
const ignoredMemoryDifference = 0.02;

const asText = (text: string | null) => text;
const asNumber = (number: number | null) => (number === null ? null : String(number));
const asYesNo = (isTrue: boolean | null) => (isTrue === null ? null : isTrue ? 'Yes' : 'No');
const joinTexts = (texts: (string | null | undefined | false)[], separator = ', ') =>
  texts.filter(Boolean).join(separator) || null;
const listText = (texts: string[]) => joinTexts(texts);
export const idOf = (...parts: unknown[]) => JSON.stringify(parts);
const momentText = (moment: string | null | undefined) => (moment ? formatMoment(new Date(moment)) : null);

const memory = (title: string) =>
  value<number>(
    title,
    (megabytes) => (megabytes === 0 ? 'None' : formatMemory(megabytes)),
    (now, before) => (Math.abs(now - before) <= Math.max(now, before) * ignoredMemoryDifference ? before : now),
  );

/** A map, because the machine decides what is looked up, and an object also has `constructor`. */
const otherScopeLabels = new Map([
  ['any', 'All addresses'],
  ['loopback', 'Only this machine'],
  ['link_local', 'Only the local network'],
  ['docker', 'Only containers'],
  ['reserved', 'Reserved address'],
]);
const isKnownScope = (scope: string): scope is AddressScope => (addressScopes as readonly string[]).includes(scope);
const scopeText = (scope: string) =>
  isKnownScope(scope) ? addressScopeLabels[scope] : (otherScopeLabels.get(scope) ?? scope);

const withPort = (address: string, port: number | string) =>
  address.includes(':') ? `[${address}]:${port}` : `${address}:${port}`;

const describeVolume = ({ name, sizeBytes, filesystemType, typeName, mounts }: StorageVolume) =>
  joinTexts(
    [name, formatBytes(sizeBytes), filesystemType ?? typeName, mounts.length > 0 && `at ${mounts.join(' and ')}`],
    ' ',
  );
const volumesText = (volumes: StorageVolume[]) => joinTexts(volumes.map(describeVolume));

/** The end of the traffic that a rule is about, such as `192.0.2.7, port 443`. */
const endText = (address: string | null, port: string | null) =>
  joinTexts([
    address && !/^(any|0\.0\.0\.0\/0|::\/0)$/.test(address) && address,
    port && port !== anyText && `port ${port}`,
  ]) ?? anyText;

const publishedText = ({ protocol, address, port, containerPort, isChosenByDocker }: PublishedPort) => {
  const inside = `${containerPort}/${protocol}`;
  if (isChosenByDocker) return `a port that Docker chooses → ${inside}`;
  return port === null ? inside : `${address ? withPort(address, port) : port} → ${inside}`;
};

type DiskItem = DiskSection['disks'][number];
type GroupItem = DiskSection['groups'][number];
type StoredFilesystem = FilesystemSection['filesystems'][number];
/** Of an older version, what changes all the time is not kept. */
type FilesystemItem = Omit<StoredFilesystem, 'space'> & Partial<Pick<StoredFilesystem, 'space'>>;

/** What each section holds, under the keys that `describeSections` gives, and how the owner reads it. */
export const sectionParts: Record<SystemSection, Record<string, Part>> = {
  system: {
    hostname: value('Hostname', asText),
    operatingSystem: value('Operating system', asText),
    release: value<SystemRelease>('Security updates until', ({ id, versionId }) => findSupportEnd(id, versionId)),
    kernel: value('Kernel', asText),
    architecture: value('Architecture', asText),
    virtualization: value<string>('Virtualization', (type) => (type === 'none' ? 'None' : type)),
    timezone: value('Timezone', asText),
    lastStartAt: value<string>('Last start', momentText, (now, before) =>
      Math.abs(Date.parse(now) - Date.parse(before)) <= ignoredStartMilliseconds ? before : now,
    ),
  },
  hardware: {
    cpuModel: value('CPU', asText),
    sockets: value('Sockets', asNumber),
    cores: value('Cores', asNumber),
    threads: value('Threads', asNumber),
    ramMb: memory('RAM'),
    swapMb: memory('Swap'),
    maker: value('Maker', asText),
    model: value('Model', asText),
    serial: value('Serial number', asText),
    biosVersion: value('BIOS version', asText),
  },
  disks: {
    disks: list<DiskItem>({
      title: 'Disks',
      // Names such as sda can change places at a restart.
      id: ({ serial, device }) => idOf(serial || device),
      name: ({ device }) => device,
      facts: (disk) => ({
        Size: formatBytes(disk.sizeBytes),
        Kind: describeDiskKind(disk),
        Model: disk.model,
        'Serial number': disk.serial,
        Partitions: volumesText(disk.volumes),
        'Mounted at': disk.volumes.length === 0 ? listText(disk.mounts) : null,
      }),
    }),
    groups: list<GroupItem>({
      title: 'Arrays, pools and volume groups',
      id: ({ kind, id }) => idOf(kind, id),
      name: describeGroupName,
      facts: (group) => ({
        Level: group.level && describeLevel(group.level),
        Members: listText(group.members.map(({ name, isWorking }) => (isWorking ? name : `${name} (not working)`))),
        Working: `${group.workingMembers} of ${group.expectedMembers}`,
        Running: asYesNo(group.isRunning),
        Volumes: volumesText(group.volumes),
        'Mounted at': listText(group.mounts),
      }),
    }),
  },
  filesystems: {
    filesystems: list<FilesystemItem>({
      title: 'Filesystems',
      id: ({ mounts }) => idOf(mounts[0]),
      name: ({ mounts }) => mounts[0] ?? 'Not mounted',
      facts: ({ type, mounts, isReadOnly, options }) => ({
        Type: type,
        'Also mounted at': listText(mounts.slice(1)),
        'Read-only': isReadOnly ? 'Yes' : null,
        Options: options && listText(options),
      }),
      current: ({ space, now }) => ({
        Size: space && formatBytes(space.sizeBytes),
        Used: space && space.usedBytes !== null ? formatBytes(space.usedBytes) : null,
        Free: space && space.freeBytes !== null ? formatBytes(space.freeBytes) : null,
        'Inodes used':
          now && now.inodesUsed !== null && now.inodesTotal
            ? `${Math.round((now.inodesUsed / now.inodesTotal) * 100)}%`
            : null,
      }),
    }),
  },
  network: {
    interfaces: list<InterfaceItem>({
      title: 'Interfaces',
      id: ({ name }) => idOf(name),
      name: ({ name }) => name,
      facts: ({ hardwareAddress, isUp, megabitsPerSecond }) => ({
        'Hardware address': hardwareAddress,
        Up: asYesNo(isUp),
        Speed: megabitsPerSecond === null ? null : `${megabitsPerSecond} Mbit/s`,
      }),
    }),
    addresses: list<NetworkAddressItem>({
      title: 'Addresses',
      id: (item) => idOf(item.interface, item.address),
      name: ({ address, prefixLength }) => `${address}/${prefixLength}`,
      facts: (item) => ({ Interface: item.interface, Reach: scopeText(item.scope) }),
    }),
    routes: list<RouteItem>({
      title: 'Routes',
      id: (item) => idOf(item.family, item.destination, item.gateway, item.interface),
      name: ({ destination, family }) =>
        destination === 'default' ? `Default, ${addressFamilyLabels[family]}` : destination,
      facts: (item) => ({ Gateway: item.gateway, Interface: item.interface }),
    }),
    dnsServers: list<DnsServerItem>({
      title: 'DNS servers',
      id: (item) => idOf(item.address, item.interface),
      name: ({ address }) => address,
      facts: (item) => ({ Interface: item.interface }),
    }),
  },
  firewall: {
    isActiveIpv4: value('UFW is on, IPv4', asYesNo),
    isActiveIpv6: value('UFW is on, IPv6', asYesNo),
    startsAtBoot: value('UFW starts at boot', asYesNo),
    logging: value('Logging', asText),
    incoming: value('Incoming traffic', asText),
    outgoing: value('Outgoing traffic', asText),
    routed: value('Forwarded traffic', asText),
    rules: list<FirewallRuleItem>({
      title: 'Rules of UFW',
      isOrdered: true,
      id: (rule) => idOf({ ...rule, comment: undefined, log: undefined }),
      name: ({ action, direction, protocol, to, toPort }) =>
        `${action} ${direction} to ${endText(to, toPort)}${protocol === anyText ? '' : ` (${protocol})`}`,
      facts: (rule) => ({
        From: endText(rule.from, rule.fromPort),
        Interface: joinTexts([rule.interfaceIn, rule.interfaceOut]),
        Family: addressFamilyLabels[rule.family],
        Log: rule.log,
        Comment: rule.comment || null,
      }),
    }),
    dockerRules: list<DockerRuleItem>({
      title: 'Rules for Docker',
      isOrdered: true,
      id: ({ family, rule }) => idOf(family, rule),
      name: ({ rule }) => rule,
      facts: ({ family, isInFile }) => ({
        Family: addressFamilyLabels[family],
        'In the file': isInFile ? null : 'No, so it is gone after a restart',
      }),
    }),
    others: list<OtherFirewallItem>({
      title: 'Other firewalls and rules by hand',
      id: ({ kind, text }) => idOf(kind, text),
      name: ({ text }) => text,
      facts: ({ kind }) => ({ Kind: kind }),
    }),
    nodeIsOn: value('Firewall of Proxmox is on', asYesNo),
    nodePolicyIn: value('Proxmox, incoming traffic', asText),
    nodePolicyOut: value('Proxmox, outgoing traffic', asText),
    nodeRules: list<NodeRuleItem>({
      title: 'Rules of the firewall of Proxmox',
      isOrdered: true,
      id: (rule) => idOf({ ...rule, comment: undefined, isEnabled: undefined }),
      name: ({ action, direction, destination, destinationPort, protocol }) =>
        `${action} ${direction} to ${endText(destination, destinationPort)}${protocol ? ` (${protocol})` : ''}`,
      facts: (rule) => ({
        From: endText(rule.source, rule.sourcePort),
        Interface: rule.interface,
        Level: joinTexts([rule.level, rule.owner], ' '),
        Enabled: rule.isEnabled ? null : 'No',
        Comment: rule.comment,
      }),
    }),
  },
  open_ports: {
    listening: list<ListeningItem>({
      title: 'Programs that listen',
      id: (item) => idOf(item.protocol, item.address, item.interface, item.port ?? item.programs),
      name: ({ protocol, address, port }) =>
        port === null ? `${address}, a port by chance (${protocol})` : `${withPort(address, port)} (${protocol})`,
      facts: ({ programs, scope }) => ({
        Program: listText([...new Set(programs.flatMap(({ program }) => program ?? []))]),
        Owner: listText([...new Set(programs.flatMap(({ user }) => user ?? []))]),
        Service: listText([...new Set(programs.flatMap(({ unit }) => unit ?? []))]),
        Reach: scopeText(scope),
      }),
      current: ({ now }) => ({ 'Port now': now && listText(now.ports.map(String)) }),
    }),
    containerPorts: list<ContainerPortItem>({
      title: 'Ports of containers',
      id: ({ container, protocol, address, port, containerPort }) =>
        idOf(container, protocol, address, port, containerPort),
      name: publishedText,
      facts: ({ container, scope }) => ({ Container: container, Reach: scopeText(scope) }),
      current: ({ now }) => ({ 'Port now': now && String(now.port) }),
    }),
    servicePorts: list<ServicePortItem>({
      title: 'Ports of Swarm services',
      id: ({ service, protocol, port, containerPort }) => idOf(service, protocol, port, containerPort),
      name: ({ port, containerPort, protocol }) => `${port} → ${containerPort}/${protocol}`,
      facts: ({ service, mode }) => ({ Service: service, Mode: mode }),
    }),
  },
  accounts: {
    users: list<LoginUserItem>({
      title: 'Users who can log in',
      id: ({ name }) => idOf(name),
      name: ({ name }) => name,
      facts: ({ userId, groupId, home, shell, password }) => ({
        'User ID': String(userId),
        'Group ID': String(groupId),
        Home: home,
        Shell: shell,
        Password: password,
      }),
    }),
    adminGroups: list<AdminGroupItem>({
      title: 'Groups with administrator rights',
      id: ({ group }) => idOf(group),
      name: ({ group }) => group,
      facts: ({ members }) => ({ Members: listText(members) ?? 'None' }),
    }),
    sudoRules: list<SudoRuleItem>({
      title: 'Rules of sudo',
      id: ({ file, text }) => idOf(file, text),
      name: ({ text }) => text,
      facts: ({ file, isWithoutPassword }) => ({ File: file, 'Without a password': isWithoutPassword ? 'Yes' : null }),
    }),
    sshKeys: list<SshKeyItem>({
      title: 'SSH keys',
      id: ({ user, path, fingerprint }) => idOf(user, path, fingerprint),
      name: ({ user, comment }) => `${user ?? 'Every user'}${comment ? `, ${comment}` : ''}`,
      facts: ({ type, fingerprint, path, options }) => ({
        Fingerprint: fingerprint,
        Type: type,
        File: path,
        Options: listText(options),
      }),
    }),
  },
  software: {
    docker: value<string | null>('Docker', (version) => version ?? notInstalled),
    tailscale: value<string | null>('Tailscale', (version) => version ?? notInstalled),
    pulseAgent: value<string | null>('Pulse agent', (version) => version ?? notInstalled),
    packages: list<PackageItem>({
      title: 'Packages',
      id: ({ name, architecture }) => idOf(name, architecture),
      name: ({ name }) => name,
      facts: ({ version, architecture, source }) => ({
        Version: version,
        Architecture: architecture,
        Source: source ?? 'None of its sources has it',
      }),
    }),
  },
  services_and_schedules: {
    bootServices: list<BootServiceItem>({
      title: 'Services that start at boot',
      id: ({ unit }) => idOf(unit),
      name: ({ unit }) => unit,
      facts: ({ description }) => ({ Description: description }),
    }),
    timers: list<TimerItem>({
      title: 'Timers',
      id: ({ unit }) => idOf(unit),
      name: ({ unit }) => unit,
      facts: ({ starts }) => ({ Starts: starts }),
      current: ({ now }) => ({ 'Last run': momentText(now?.lastRunAt), 'Next run': momentText(now?.nextRunAt) }),
    }),
    cronJobs: list<CronJobItem>({
      title: 'Cron jobs',
      id: ({ file, user, schedule, command }) => idOf(file, user, schedule, command),
      name: ({ command }) => command,
      facts: ({ schedule, user, file }) => ({ Schedule: schedule, User: user, File: file }),
    }),
  },
  containers: {
    containers: list<ContainerItem>({
      title: 'Containers',
      id: ({ name }) => idOf(name),
      name: ({ name }) => name,
      facts: (item) => ({
        Image: item.image,
        'Image ID': item.imageId,
        Ports: listText(item.ports.map(publishedText)),
        Volumes: listText(
          item.volumes.map(
            ({ source, target, isReadOnly }) => `${source} → ${target}${isReadOnly ? ' (read-only)' : ''}`,
          ),
        ),
        Networks: listText(item.networks),
        'Restart policy': item.restartPolicy,
        'Environment variables': listText(item.environmentNames),
        'Compose project': item.composeProject,
        Swarm: item.isSwarmService ? 'A service of Swarm' : null,
      }),
      current: ({ now }) => ({ State: now?.state }),
      // While Docker restarts, a container has no ports, and of a service only the stopped containers of before are there.
      settle: (item, before) => {
        if (item.now?.state === 'running') return item;
        if (item.isSwarmService) return { ...before, now: item.now };
        return item.imageId === before.imageId ? { ...item, ports: before.ports, networks: before.networks } : item;
      },
    }),
  },
};
