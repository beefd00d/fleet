import { z } from 'zod';
import {
  addressFamilies,
  addressFamilySchema,
  type AddressEvidence,
  type AddressFamily,
  type AddressScope,
  type Disk,
  type VirtualizationKind,
} from '../../shared';
import type { machine } from '../database/schema';
import { normalizeAddress } from '../machines/addressScope';

const knownSchemaVersion = 1;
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
      mount_points: z.array(z.string()),
      arrays: z.array(text),
    }),
  ),
  'hardware.filesystems': z.array(z.object({ size_bytes: count })),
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
      kind: z.enum(['vm', 'lxc']),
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
          addresses: z.array(
            z.object({
              address: z.union([z.ipv4(), z.ipv6()]),
              family: addressFamilySchema,
              prefix_length: count,
              scope: z.string(),
            }),
          ),
        }),
      ),
    }),
  ),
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

/** A virtual machine or container, as its node describes it. Nothing inside it was asked. */
export interface DetectedGuest {
  /** The number that Proxmox gave it. */
  id: number;
  kind: 'vm' | 'lxc';
  name: string | null;
  state: string;
  isTemplate: boolean;
  bridges: string[];
  specs: DetectedSpecs;
  addresses: DetectedAddress[];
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
  /** Null when they could not be read. With `isComplete` false, an address that is not here may still exist. */
  addresses: { found: DetectedAddress[]; isComplete: boolean; isProviderDataUnread: boolean } | null;
  /** The full name on the tailnet. Null when it is not known. */
  tailnetName: string | null;
  /** Null when the machine is not a Proxmox node. */
  proxmox: DetectedProxmox | null;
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
  const filesystems = read('hardware.filesystems');
  const addresses = read('network.addresses');
  const providerData = read('network.cloud_init')?.value;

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
        disks: disks
          .filter(({ size_bytes: size }) => size >= smallestDiskBytes)
          .map((disk) => ({
            device: disk.name,
            sizeGb: Math.round(disk.size_bytes / bytesPerGigabyte),
            type: findDiskType(disk, virtualizationKind),
            mounts: disk.mount_points,
            raidMembership: disk.arrays.join(', ') || null,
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
    addresses: addresses
      ? {
          found: describeAddresses(addresses.value, {
            outgoing: read('network.outgoing')?.value,
            providerNames: providerData?.addresses ?? [],
            isVirtual: virtualizationKind !== undefined && virtualizationKind !== 'bare_metal',
          }),
          isComplete: addresses.isComplete,
          isProviderDataUnread: unread.some((line) => line.startsWith('network.cloud_init:')),
        }
      : null,
    tailnetName: read('tailscale.name')?.value.full_name ?? null,
    proxmox: node
      ? { node: { name: node.name, version: node.version, inCluster: node.in_cluster }, storage, guests }
      : null,
    unread,
  };
}

const toGigabytes = (bytes: number) => Math.round(bytes / bytesPerGigabyte);
const toMegabytes = (kilobytes: number) => Math.round(kilobytes / kilobytesPerMegabyte);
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
  id,
  kind,
  name,
  state,
  is_template: isTemplate,
  cores,
  memory_bytes: memory,
  disks,
  networks,
}: z.infer<(typeof checks)['proxmox.guests']>[number]): DetectedGuest {
  const sizes = disks.map(({ size_bytes: size }) => size);
  return {
    id,
    kind,
    name,
    state,
    isTemplate,
    bridges: [...new Set(networks.flatMap(({ bridge }) => bridge ?? []))],
    specs: {
      virtualization: kind === 'vm' ? 'kvm' : 'lxc',
      threads: cores,
      ramMb: memory === null ? null : Math.round((memory / bytesPerGigabyte) * megabytesPerGigabyte),
      disks: disks.map(({ name: device, size_bytes: size }) => ({
        device,
        sizeGb: size === null ? null : toGigabytes(size),
        type: 'virtual',
        mounts: [],
        raidMembership: null,
      })),
      // A sum without one of them would be wrong.
      diskTotalGb: sizes.includes(null)
        ? null
        : toGigabytes(sizes.reduce<number>((total, size) => total + (size ?? 0), 0)),
    },
    addresses: networks.flatMap(({ name: networkInterface, addresses }) =>
      addresses.flatMap(({ address, family, prefix_length: prefix, scope }) =>
        isReadScope(scope)
          ? [
              {
                address: normalizeAddress(address),
                family,
                scope,
                interface: networkInterface,
                prefix,
                isOutgoing: false,
                evidence: null,
              },
            ]
          : [],
      ),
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
