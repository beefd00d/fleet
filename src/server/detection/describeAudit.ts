import { z } from 'zod';
import {
  addressFamilies,
  addressFamilySchema,
  type AddressEvidence,
  type AddressFamily,
  type AddressScope,
  diskGroupKinds,
  guestKindSchema,
  memberRoles,
  type Disk,
  type DiskSection,
  type FilesystemSection,
  type StorageVolume,
  type VirtualizationKind,
} from '../../shared';
import type { guest, machine } from '../database/schema';
import { normalizeAddress } from '../machines/addressScope';
import type { DetectedLockdown, PublicTcpPort, SshEvidence } from '../ssh/lockdownState';

const knownSchemaVersion = 1;
const tailnetInterface = 'tailscale0';
const longestText = 200;
// What fleet-audit says about something that the machine does not have, which is nothing to report.
const absentReason = 'not installed';
const kilobytesPerMegabyte = 1024;
const megabytesPerGigabyte = 1024;
const bytesPerGigabyte = 1024 ** 3;
const megahertzPerGigahertz = 1000;
// A provider hands its settings to a virtual machine on a tiny disk, which stores nothing for the owner.
const smallestDiskBytes = bytesPerGigabyte;

const virtualizationKindOf: Partial<Record<string, VirtualizationKind>> = {
  none: 'bare_metal',
  kvm: 'kvm',
  qemu: 'kvm',
  amazon: 'kvm',
  google: 'kvm',
  lxc: 'lxc',
  'lxc-libvirt': 'lxc',
};

// The order in which the owner reads them: how the world reaches the machine first.
const readScopes = ['public', 'tailnet', 'private'] as const satisfies AddressScope[];
type DetectedScope = (typeof readScopes)[number];
const isReadScope = (scope: string): scope is DetectedScope => (readScopes as readonly string[]).includes(scope);

const text = z.string().max(longestText);
const count = z.number().int().nonnegative();
// A label can be longer than other names, and must not cost the whole answer.
const cutText = z.string().transform((value) => value.slice(0, longestText));
// Missing in the answer of an older fleet-audit.
const laterText = cutText.nullable().default(null);
const laterCount = count.nullable().default(null);

const volumeSchema = z.object({
  name: text,
  type_name: cutText.nullable(),
  size_bytes: count,
  filesystem_type: text.nullable(),
  label: cutText.nullable(),
  encrypted: z.boolean(),
  group: z.string().nullable(),
  mount_points: z.array(z.string()),
});

/** The whole answer. `docs/bootstrap.md` describes it. Each check is examined by itself, so that one cannot cost the others. */
const auditSchema = z.object({
  schema_version: z.literal(knownSchemaVersion),
  sections: z.record(z.string(), z.record(z.string(), z.unknown())),
});

const checkSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('known'), value: z.unknown() }),
  z.object({ status: z.literal('partial'), value: z.unknown() }),
  z.object({ status: z.literal('unknown'), reason: z.string() }),
]);

const checks = {
  'system.hostname': z.object({ running: text }),
  'system.operating_system': z.object({ name: text.nullable() }),
  'system.kernel': z.object({ release: text, architecture: text }),
  'system.virtualization': z.object({ type: text }),
  'hardware.processor': z.object({
    model: text.nullable(),
    maximum_megahertz: z.number().positive().nullable(),
    sockets: count.nullable(),
    cores: count.nullable(),
    threads: count.positive().nullable(),
  }),
  'hardware.memory': z.object({ total_kilobytes: count, swap_kilobytes: count }),
  'hardware.disks': z.array(
    z.object({
      name: text,
      size_bytes: count,
      rotational: z.boolean(),
      transport: laterText,
      model: laterText,
      serial: laterText,
      mount_points: z.array(z.string()),
      arrays: z.array(text),
      volumes: z.array(volumeSchema).optional(),
    }),
  ),
  'hardware.disk_groups': z.array(
    z.object({
      id: z.string(),
      kind: z.enum(diskGroupKinds),
      name: cutText,
      level: text.nullable(),
      expected_members: count,
      working_members: count,
      is_running: z.boolean().nullable(),
      members: z.array(
        z.object({
          name: text,
          disk: text.nullable(),
          role: z.enum(memberRoles),
          is_working: z.boolean(),
        }),
      ),
      size_bytes: count.nullable(),
      used_bytes: count.nullable(),
      free_bytes: count.nullable(),
      mount_points: z.array(z.string()),
      volumes: z.array(volumeSchema),
    }),
  ),
  'hardware.filesystems': z.array(
    z.object({
      type: laterText,
      mount_points: z.array(z.string()).default([]),
      read_only: z.boolean().nullable().default(null),
      size_bytes: count,
      used_bytes: laterCount,
      free_bytes: laterCount,
    }),
  ),
  'network.addresses': z.array(
    z.object({
      address: z.union([z.ipv4(), z.ipv6()]),
      family: addressFamilySchema,
      interface: text,
      prefix_length: count,
      scope: z.string(),
    }),
  ),
  'network.outgoing': z.object({ ipv4: z.string().nullable(), ipv6: z.string().nullable() }),
  'network.cloud_init': z.object({
    addresses: z.array(z.object({ address: z.union([z.ipv4(), z.ipv6()]), name: z.string() })),
  }),
  // Becomes part of a command that the owner copies, so it must be nothing but a hostname.
  'tailscale.name': z.object({ full_name: z.hostname() }),
  'proxmox.node': z.object({ name: text, version: text, in_cluster: z.boolean() }),
  'proxmox.storage': z.array(
    z.object({
      name: text,
      type: text,
      enabled: z.boolean(),
      active: z.boolean(),
      size_bytes: count.nullable(),
      used_bytes: count.nullable(),
    }),
  ),
  'proxmox.guests': z.array(
    z.object({
      id: count.positive(),
      kind: guestKindSchema,
      name: text.nullable(),
      state: text,
      is_template: z.boolean(),
      cores: count.nullable(),
      memory_bytes: count.nullable(),
      disks: z.array(z.object({ name: text, size_bytes: count.nullable() })),
      networks: z.array(
        z.object({
          name: text,
          bridge: text.nullable(),
          // Of the others, neither the settings nor the running container say all addresses.
          complete_families: z.array(addressFamilySchema),
          addresses: z.array(
            z.object({
              address: z.union([z.ipv4(), z.ipv6()]),
              family: addressFamilySchema,
            }),
          ),
        }),
      ),
    }),
  ),
  'recovery.lockdown': z.object({ locked_down: z.boolean(), confirmed_at: z.iso.datetime().nullable() }),
  'ssh.listening': z.array(z.object({ address: text, port: count })),
  'ssh.at_next_start': z.array(z.object({ unit: text, ports: z.array(count) })),
  'firewall.ssh_openings': z.array(z.object({ family: addressFamilySchema, rule: cutText, source: text.nullable() })),
  'firewall.ufw_rules': z.object({
    rules: z.array(
      z.object({
        action: text,
        direction: text,
        protocol: text,
        to_port: text,
        from_address: text,
        interface_in: text.nullable(),
        comment: cutText,
      }),
    ),
  }),
  'ssh.settings': z.object({ port: z.array(count) }),
} as const;
type CheckName = keyof typeof checks;

type Machine = typeof machine.$inferSelect;
type SpecColumn =
  'os' | 'arch' | 'virtualization' | 'threads' | 'cpuModel' | 'cpuGhz' | 'ramMb' | 'disks' | 'diskTotalGb';

/** A missing field could not be read. Null means that the machine does not say. */
export type DetectedSpecs = Partial<Pick<Machine, SpecColumn>>;

export interface DetectedAddress {
  address: string;
  family: AddressFamily;
  /** Whether a private address is at home is known to Fleet only. */
  scope: DetectedScope;
  interface: string;
  prefix: number;
  /** Used for traffic to the internet. */
  isOutgoing: boolean;
  evidence: AddressEvidence | null;
}

export interface SystemFacts {
  hostname: string;
  operatingSystem: string | null;
  kernel: string;
  architecture: string;
  virtualization: string;
}

export interface HardwareFacts {
  cpuModel: string | null;
  sockets: number | null;
  cores: number | null;
  threads: number | null;
  ramMb: number;
  swapMb: number;
}

/** A virtual machine or container, as its node describes it. */
export interface DetectedGuest extends Omit<
  typeof guest.$inferSelect,
  'id' | 'createdAt' | 'updatedAt' | 'nodeId' | 'firstSeenAt' | 'lastSeenAt' | 'goneAt'
> {
  /** The network cards that may have more addresses of a family than those here. */
  unreadAddresses: { networkInterface: string; family: AddressFamily }[];
}

export interface DetectedProxmox {
  node: { name: string; version: string; inCluster: boolean };
  /** Null when they could not be read. */
  storage: { name: string; type: string; isActive: boolean; sizeGb: number | null; usedGb: number | null }[] | null;
  /** With `isComplete` false, a guest that is not here may still exist. */
  guests: { found: DetectedGuest[]; isComplete: boolean } | null;
}

export interface Detection {
  specs: DetectedSpecs;
  /** Null when a part of it could not be read, because that would look like a change. */
  system: SystemFacts | null;
  hardware: HardwareFacts | null;
  /** Everything about the disks. `specs.disks` is the short form, and all that an older fleet-audit gives. */
  disks: DiskSection | null;
  filesystems: FilesystemSection | null;
  /** Null when they could not be read. Of a family that is not complete, an address that is not here may still exist. */
  addresses: { found: DetectedAddress[]; completeFamilies: AddressFamily[]; isProviderDataUnread: boolean } | null;
  /** The full name on the tailnet. Null when it is not known. */
  tailnetName: string | null;
  /** Null when the machine is not a Proxmox node. */
  proxmox: DetectedProxmox | null;
  ssh: SshEvidence;
  /** Whether public SSH was closed, and when. Null when it is not known. */
  lockdown: DetectedLockdown | null;
  /** The checks that gave no usable answer, for the log. */
  unread: string[];
}

/** What the output of `fleet-audit` says about a machine, or null when it is something else or has a newer format. */
export function describeAudit(audit: unknown): Detection | null {
  const parsed = auditSchema.safeParse(audit);
  if (!parsed.success) return null;
  const { sections } = parsed.data;
  const unread: string[] = [];

  const read = <Name extends CheckName>(name: Name) => {
    const [section = '', check = ''] = name.split('.');
    const answer = sections[section]?.[check];
    // An older fleet-audit does not have every check. The button in Fleet does not update it.
    if (answer === undefined) return undefined;
    const result = checkSchema.safeParse(answer);
    if (result.success && result.data.status === 'unknown') {
      if (result.data.reason !== absentReason) unread.push(`${name}: ${result.data.reason}`);
      return undefined;
    }
    const value = checks[name].safeParse(result.success && 'value' in result.data ? result.data.value : undefined);
    if (!value.success) {
      unread.push(`${name}: unexpected answer`);
      return undefined;
    }
    return {
      value: value.data as z.infer<(typeof checks)[Name]>,
      isComplete: result.success && result.data.status === 'known',
    };
  };

  const hostname = read('system.hostname')?.value;
  const operatingSystem = read('system.operating_system')?.value;
  const kernel = read('system.kernel')?.value;
  const virtualization = read('system.virtualization')?.value;
  const processor = read('hardware.processor')?.value;
  const memory = read('hardware.memory')?.value;
  const disks = read('hardware.disks')?.value;
  const groups = read('hardware.disk_groups')?.value;
  const filesystems = read('hardware.filesystems');
  const addresses = read('network.addresses');
  const providerData = read('network.cloud_init')?.value;
  const lockdown = read('recovery.lockdown')?.value;
  const sshSockets = read('ssh.listening');
  const serversAtStart = read('ssh.at_next_start');
  const openings = read('firewall.ssh_openings');
  const firewallRules = read('firewall.ufw_rules');
  const ssh: SshEvidence = {
    sshPorts: sshSockets?.isComplete ? listOpenPorts(sshSockets.value) : null,
    openings: openings?.isComplete ? openings.value : null,
    portsAtStart: serversAtStart?.isComplete
      ? [...new Set(serversAtStart.value.flatMap(({ ports }) => ports))].sort((first, second) => first - second)
      : null,
    publicPorts: listPublicPorts(firewallRules?.value.rules ?? []),
    hasUnread:
      serversAtStart?.isComplete === false ||
      unread.some((check) => /^(ssh\.at_next_start|firewall\.ufw_rules):/.test(check)),
  };

  const node = read('proxmox.node')?.value;
  const storage =
    read('proxmox.storage')?.value.map(({ name, type, active, size_bytes: size, used_bytes: used }) => ({
      name,
      type,
      isActive: active,
      sizeGb: size === null ? null : toGigabytes(size),
      usedGb: used === null ? null : toGigabytes(used),
    })) ?? null;
  const reportedGuests = read('proxmox.guests');
  const guests = reportedGuests
    ? { found: reportedGuests.value.map(describeGuest), isComplete: reportedGuests.isComplete }
    : null;

  const virtualizationKind = virtualization && (virtualizationKindOf[virtualization.type] ?? 'other');
  const specs: DetectedSpecs = {
    ...(operatingSystem && { os: operatingSystem.name }),
    ...(kernel && { arch: kernel.architecture }),
    ...(virtualizationKind && { virtualization: virtualizationKind }),
    ...(processor && {
      threads: processor.threads,
      cpuModel: processor.model,
      cpuGhz:
        processor.maximum_megahertz === null ? null : roundTo(processor.maximum_megahertz / megahertzPerGigahertz, 2),
    }),
    ...(memory && { ramMb: toMegabytes(memory.total_kilobytes) }),
    // Without it the type of every disk would seem to change.
    ...(disks &&
      virtualizationKind && {
        disks: disks.filter(isRealDisk).map((disk) => ({
          device: disk.name,
          sizeGb: Math.round(disk.size_bytes / bytesPerGigabyte),
          type: findDiskType(disk, virtualizationKind),
          mounts: disk.mount_points,
          raidMembership: disk.arrays.join(', ') || null,
          serial: disk.serial,
        })),
      }),
    // A sum without one of them would look like a lost disk.
    ...(filesystems?.isComplete && {
      diskTotalGb: Math.round(
        filesystems.value.reduce((total, { size_bytes: size }) => total + size, 0) / bytesPerGigabyte,
      ),
    }),
  };

  return {
    specs,
    system:
      hostname && operatingSystem && kernel && virtualization
        ? {
            hostname: hostname.running,
            operatingSystem: operatingSystem.name,
            kernel: kernel.release,
            architecture: kernel.architecture,
            virtualization: virtualization.type,
          }
        : null,
    hardware:
      processor && memory
        ? {
            cpuModel: processor.model,
            sockets: processor.sockets,
            cores: processor.cores,
            threads: processor.threads,
            ramMb: toMegabytes(memory.total_kilobytes),
            swapMb: toMegabytes(memory.swap_kilobytes),
          }
        : null,
    disks:
      disks && virtualizationKind && groups && disks.every(({ volumes }) => volumes)
        ? {
            disks: disks.filter(isRealDisk).map((disk) => ({
              device: disk.name,
              sizeBytes: disk.size_bytes,
              type: findDiskType(disk, virtualizationKind),
              transport: disk.transport,
              model: disk.model,
              serial: disk.serial,
              mounts: disk.mount_points,
              volumes: (disk.volumes ?? []).map(describeVolume),
            })),
            groups: groups.map((group) => ({
              id: group.id,
              kind: group.kind,
              name: group.name,
              level: group.level,
              expectedMembers: group.expected_members,
              workingMembers: group.working_members,
              isRunning: group.is_running,
              members: group.members.map(({ is_working: isWorking, ...member }) => ({ ...member, isWorking })),
              mounts: group.mount_points,
              volumes: group.volumes.map(describeVolume),
              space: group.size_bytes === null ? null : describeSpace({ ...group, size_bytes: group.size_bytes }),
            })),
          }
        : null,
    // One that is missing would look unmounted.
    filesystems: filesystems?.isComplete
      ? {
          filesystems: filesystems.value.map((filesystem) => ({
            type: filesystem.type ?? 'unknown',
            mounts: filesystem.mount_points,
            isReadOnly: filesystem.read_only,
            space: describeSpace(filesystem),
          })),
        }
      : null,
    addresses: addresses
      ? {
          found: describeAddresses(addresses.value, {
            outgoing: read('network.outgoing')?.value,
            providerNames: providerData?.addresses ?? [],
            isVirtual: virtualizationKind !== undefined && virtualizationKind !== 'bare_metal',
          }),
          completeFamilies: addresses.isComplete ? [...addressFamilies] : [],
          isProviderDataUnread: unread.some((line) => line.startsWith('network.cloud_init:')),
        }
      : null,
    tailnetName: read('tailscale.name')?.value.full_name ?? null,
    proxmox: node
      ? { node: { name: node.name, version: node.version, inCluster: node.in_cluster }, storage, guests }
      : null,
    ssh,
    lockdown: lockdown
      ? {
          ...ssh,
          isLockedDown: lockdown.locked_down,
          since: lockdown.confirmed_at,
          configuredPorts: read('ssh.settings')?.value.port ?? [],
        }
      : null,
    unread,
  };
}

/** Without the ones that only programs on the machine reach, such as a forwarded port of a login. */
const listOpenPorts = (sockets: { address: string; port: number }[]): number[] => [
  ...new Set(sockets.filter(({ address }) => !/^(127\.|::1$)/.test(address)).map(({ port }) => port)),
];

type FirewallRule = z.infer<(typeof checks)['firewall.ufw_rules']>['rules'][number];
const anyAddresses = ['0.0.0.0/0', '::/0', 'any'];
const acceptingActions = ['allow', 'limit'];
/** `comment` of the rules that the firewall role has made. */
const fleetComment = 'fleet';
/** Each is asked from outside, so rules for long ranges are cut off here. */
const mostPublicPorts = 500;

/** The TCP ports that UFW's own rules let everybody reach, those of the shortest ranges first. A rule for all ports is among the openings for SSH. */
function listPublicPorts(rules: FirewallRule[]): PublicTcpPort[] {
  const ranges: { first: number; last: number; isFleet: boolean }[] = [];
  for (const rule of rules) {
    const isPublic =
      acceptingActions.includes(rule.action) &&
      rule.direction === 'in' &&
      rule.protocol !== 'udp' &&
      rule.interface_in !== tailnetInterface &&
      anyAddresses.includes(rule.from_address);
    if (!isPublic || !/^[\d,:]+$/.test(rule.to_port)) continue;
    for (const range of rule.to_port.split(',')) {
      const [first = 0, last = first] = range.split(':').map(Number);
      ranges.push({ first, last, isFleet: rule.comment === fleetComment });
    }
  }
  const isFleetOf = new Map<number, boolean>();
  for (const { first, last, isFleet } of ranges.sort(
    (one, other) => one.last - one.first - (other.last - other.first),
  )) {
    for (let port = first; port <= last && isFleetOf.size < mostPublicPorts; port += 1) {
      isFleetOf.set(port, isFleetOf.get(port) === true || isFleet);
    }
  }
  return [...isFleetOf].map(([port, isFleet]) => ({ port, isFleet })).sort((one, other) => one.port - other.port);
}

const toGigabytes = (bytes: number) => Math.round(bytes / bytesPerGigabyte);
const toMegabytes = (kilobytes: number) => Math.round(kilobytes / kilobytesPerMegabyte);
const isRealDisk = ({ size_bytes: size }: { size_bytes: number }) => size >= smallestDiskBytes;

const describeSpace = (space: { size_bytes: number; used_bytes: number | null; free_bytes: number | null }) => ({
  sizeBytes: space.size_bytes,
  usedBytes: space.used_bytes,
  freeBytes: space.free_bytes,
});

const describeVolume = (volume: z.infer<typeof volumeSchema>): StorageVolume => ({
  name: volume.name,
  sizeBytes: volume.size_bytes,
  typeName: volume.type_name,
  filesystemType: volume.filesystem_type,
  label: volume.label,
  isEncrypted: volume.encrypted,
  group: volume.group,
  mounts: volume.mount_points,
});

const roundTo = (value: number, digits: number) => Number(value.toFixed(digits));

function findDiskType(
  { name, rotational }: { name: string; rotational: boolean },
  virtualization: VirtualizationKind,
): Disk['type'] {
  // What a virtual disk says about itself is not true of the real one.
  if (virtualization !== 'bare_metal') return 'virtual';
  if (name.startsWith('nvme')) return 'nvme';
  return rotational ? 'hdd' : 'ssd';
}

function describeGuest({
  id: number,
  is_template: isTemplate,
  memory_bytes: memory,
  disks,
  networks,
  ...values
}: z.infer<(typeof checks)['proxmox.guests']>[number]): DetectedGuest {
  const sizes = disks.map(({ size_bytes: size }) => size);
  return {
    ...values,
    number,
    isTemplate,
    ramMb: memory === null ? null : Math.round((memory / bytesPerGigabyte) * megabytesPerGigabyte),
    disks: disks.map(({ name, size_bytes: size }) => ({ name, sizeGb: size === null ? null : toGigabytes(size) })),
    // A sum without one of them would be wrong.
    diskTotalGb: sizes.includes(null)
      ? null
      : toGigabytes(sizes.reduce<number>((total, size) => total + (size ?? 0), 0)),
    bridges: [...new Set(networks.flatMap(({ bridge }) => bridge ?? []))],
    addresses: networks.flatMap(({ name: networkInterface, addresses }) =>
      addresses.map(({ address, family }) => ({ address: normalizeAddress(address), family, networkInterface })),
    ),
    unreadAddresses: networks.flatMap(({ name: networkInterface, complete_families: complete }) =>
      addressFamilies.filter((family) => !complete.includes(family)).map((family) => ({ networkInterface, family })),
    ),
  };
}

interface NetworkEvidence {
  outgoing: Record<AddressFamily, string | null> | undefined;
  providerNames: { address: string; name: string }[];
  isVirtual: boolean;
}

function describeAddresses(
  reported: z.infer<(typeof checks)['network.addresses']>,
  { outgoing, providerNames, isVirtual }: NetworkEvidence,
): DetectedAddress[] {
  const nameOf = new Map(providerNames.map(({ address, name }) => [normalizeAddress(address), name.toLowerCase()]));
  const publicInterfaces = new Set(
    reported.filter(({ scope }) => scope === 'public').map(({ interface: networkInterface }) => networkInterface),
  );

  // The strongest evidence first: what the provider says, then how the network is built.
  const findEvidence = (address: string, networkInterface: string): AddressEvidence | null => {
    const name = nameOf.get(address);
    if (name?.startsWith('anchor')) return 'cloud_init_anchor';
    if (name?.startsWith('private')) return 'cloud_init_private';
    if (publicInterfaces.has(networkInterface)) return 'shared_interface';
    return isVirtual ? 'separate_interface' : null;
  };

  const found = new Map<string, DetectedAddress>();
  for (const { address: written, family, scope, interface: networkInterface, prefix_length: prefix } of reported) {
    const address = normalizeAddress(written);
    // The same address can be on two interfaces. Documentation, test and Docker addresses belong to no machine.
    if (found.has(address) || !isReadScope(scope)) continue;
    found.set(address, {
      address,
      family,
      scope,
      interface: networkInterface,
      prefix,
      isOutgoing: outgoing?.[family] === written,
      evidence: scope === 'private' ? findEvidence(address, networkInterface) : null,
    });
  }
  return [...found.values()].sort(
    (first, second) =>
      readScopes.indexOf(first.scope) - readScopes.indexOf(second.scope) ||
      addressFamilies.indexOf(first.family) - addressFamilies.indexOf(second.family),
  );
}
