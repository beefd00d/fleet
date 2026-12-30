import { and, asc, desc, eq, inArray, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import {
  describeAddressPlace,
  diskSectionSchema,
  filesystemSectionSchema,
  findSetupExclusion,
  isProxmoxNode,
  isServer,
  type MachineDetails,
} from '../../shared';
import { readKernel } from '../detection/readKernel';
import { readSection } from '../detection/readSection';
import type { Database, Reader } from '../database/connection';
import {
  fleetKey,
  location,
  machine,
  machineAddress,
  machineRole,
  machineTag,
  provider,
  role,
  tag,
} from '../database/schema';
import { formatMoment } from '../formatMoment';
import { networkOf } from './addressScope';
import { getWebSettings } from '../settings';
import { findHostingChangeProblem } from './changeHosting';
import { listPossibleKinds } from './changeMachine';
import { describeStorage } from './describeStorage';
import { describeStatus } from './health';
import { readMainRoleCode } from './mainRole';
import { readProxmoxFacts } from './proxmoxFacts';

/** The fields that the owner edits, as the form shows them. */
export function readDetails(database: Reader, machineId: string): MachineDetails | undefined {
  const row = database
    .select({ machine, providerName: provider.name })
    .from(machine)
    .leftJoin(provider, eq(machine.providerId, provider.id))
    .where(eq(machine.id, machineId))
    .get();
  if (!row) return undefined;
  const { machine: values, providerName } = row;
  return {
    kind: values.kind,
    purpose: values.purpose,
    additionalRoleCodes: database
      .select({ code: role.code })
      .from(machineRole)
      .innerJoin(role, eq(machineRole.roleId, role.id))
      .where(eq(machineRole.machineId, machineId))
      .orderBy(asc(role.code))
      .all()
      .map(({ code }) => code),
    tags: database
      .select({ name: tag.name })
      .from(machineTag)
      .innerJoin(tag, eq(machineTag.tagId, tag.id))
      .where(eq(machineTag.machineId, machineId))
      .orderBy(asc(tag.name))
      .all()
      .map(({ name }) => name),
    alwaysOn: values.alwaysOn,
    isHomeGateway: values.isHomeGateway,
    acceptsNewServices: values.acceptsNewServices,
    placementNotes: values.placementNotes,
    notes: values.notes,
    providerName,
    productName: values.productName,
    providerLabel: values.providerLabel,
    consoleUrl: values.consoleUrl,
    priceCents: values.priceCents,
    termMonths: values.termMonths,
    renewalDate: values.renewalDate,
    networkGbps: values.networkGbps,
    trafficUnmetered: values.trafficUnmetered,
    trafficAllowanceTb: values.trafficAllowanceTb,
    trafficResetDay: values.trafficResetDay,
    trafficCounting: values.trafficCounting,
  };
}

/** What to look at when the main role and the system disagree. Fleet changes neither by itself. */
function findRoleNote({ isNode, hasProxmox, wasRead }: { isNode: boolean; hasProxmox: boolean; wasRead: boolean }) {
  if (hasProxmox && !isNode) {
    return 'Proxmox runs on this machine, but its main role is another one. Give it the main role Proxmox node to see its virtual machines and containers';
  }
  if (isNode && wasRead && !hasProxmox) {
    return 'The main role of this machine is Proxmox node, but Fleet has not found Proxmox on it';
  }
  return null;
}

/** Everything the page of one machine shows. */
export function readMachine(database: Database, machineId: string) {
  const parent = alias(machine, 'parent');
  const row = database
    .select({
      target: machine,
      id: machine.id,
      name: machine.name,
      identifier: machine.identifier,
      kind: machine.kind,
      lifecycle: machine.lifecycle,
      isCentral: machine.isCentral,
      hosting: machine.hosting,
      tailnetName: machine.tailnetName,
      detectedLocation: machine.detectedLocation,
      os: machine.os,
      arch: machine.arch,
      virtualization: machine.virtualization,
      disks: machine.disks,
      threads: machine.threads,
      cpuModel: machine.cpuModel,
      cpuGhz: machine.cpuGhz,
      ramMb: machine.ramMb,
      diskTotalGb: machine.diskTotalGb,
      specsSource: machine.specsSource,
      specsDetectedAt: machine.specsDetectedAt,
      updatedAt: machine.updatedAt,
      primaryRoleId: machine.primaryRoleId,
      locationId: machine.locationId,
      city: location.city,
      country: location.country,
      parentId: machine.parentId,
      parentName: parent.name,
    })
    .from(machine)
    .leftJoin(location, eq(machine.locationId, location.id))
    .leftJoin(parent, eq(machine.parentId, parent.id))
    .where(eq(machine.id, machineId))
    .get();
  const details = readDetails(database, machineId);
  if (!row || !details) return null;

  const { target, updatedAt, specsDetectedAt, disks, ...values } = row;
  const filesystemSection = readSection(database, machineId, 'filesystems', filesystemSectionSchema);
  const proxmox = readProxmoxFacts(database, machineId);
  // A guest that the owner had added as a machine has no parent.
  const isInside = or(
    eq(machine.parentId, machineId),
    inArray(machine.id, proxmox?.guests.map((guest) => guest.machineId) ?? []),
  );
  const addressesOf = new Map<string, string[]>();
  for (const { childId, address } of database
    .select({ childId: machine.id, address: machineAddress.address })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(and(isInside, eq(machineAddress.status, 'active')))
    .orderBy(asc(machineAddress.family), asc(machineAddress.address))
    .all()) {
    addressesOf.set(childId, [...(addressesOf.get(childId) ?? []), address]);
  }
  const mainRoleCode = readMainRoleCode(database, machineId);
  const isNode = isProxmoxNode(mainRoleCode);
  const isGuestOnly = row.lifecycle === 'unassigned' && row.parentId !== null;
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_ADMIN_USER: adminUser } = getWebSettings();
  return {
    ...values,
    ...describeStatus(row.lifecycle),
    ...(isGuestOnly && { reasons: ['Found on its Proxmox node. Fleet only shows it, and never logs in to it'] }),
    details,
    possibleKinds: listPossibleKinds(database, target),
    /** Why "Is it rented or at home?" cannot be corrected, or null. */
    hostingProblem: findHostingChangeProblem(database, target),
    setupExclusion: findSetupExclusion(details.kind, mainRoleCode),
    seenUpdatedAt: updatedAt.getTime(),
    specsDetectedAt: specsDetectedAt && formatMoment(specsDetectedAt),
    storage: describeStorage({
      disks,
      diskSection: readSection(database, machineId, 'disks', diskSectionSchema)?.data ?? null,
      filesystemSection: filesystemSection?.data ?? null,
    }),
    /** When the used and free space was read. Null when `fleet-audit` does not report it yet. */
    spaceMeasuredAt: filesystemSection?.data.filesystems.some(({ space }) => space.usedBytes !== null)
      ? formatMoment(filesystemSection.seenAt)
      : null,
    kernel: readKernel(database, machineId),
    proxmox,
    roleNote: findRoleNote({ isNode, hasProxmox: proxmox !== null, wasRead: specsDetectedAt !== null }),
    // Only over the tailnet, because that is the only way in that stays open.
    sshCommand: row.tailnetName && adminUser ? `ssh ${adminUser}@${row.tailnetName}` : null,
    // Nothing else gets this name in DNS. At home it is the name on the tailnet.
    hostname:
      row.name && baseDomain && row.hosting === 'provider' && isServer(details.kind)
        ? `${row.name}.${baseDomain}`
        : null,
    publicKey:
      row.lifecycle === 'awaiting_ip'
        ? (database
            .select({ key: fleetKey.publicKey })
            .from(fleetKey)
            .where(and(eq(fleetKey.type, 'ed25519'), isNull(fleetKey.retiredAt)))
            .get()?.key ?? null)
        : null,
    addresses: database
      .select({
        id: machineAddress.id,
        address: machineAddress.address,
        family: machineAddress.family,
        scope: machineAddress.scope,
        label: machineAddress.label,
        isPrimary: machineAddress.isPrimary,
        source: machineAddress.source,
        status: machineAddress.status,
        networkInterface: machineAddress.interface,
        prefix: machineAddress.prefix,
        evidence: machineAddress.evidence,
        reverseNames: machineAddress.reverseNames,
        reverseLookedUpAt: machineAddress.reverseLookedUpAt,
        lastSeenAt: machineAddress.lastSeenAt,
      })
      .from(machineAddress)
      .where(eq(machineAddress.machineId, machineId))
      .orderBy(
        asc(machineAddress.family),
        desc(machineAddress.isPrimary),
        // 'active' comes before 'missing'.
        asc(machineAddress.status),
        asc(machineAddress.address),
      )
      .all()
      .map(({ networkInterface, prefix, evidence, reverseLookedUpAt, lastSeenAt, ...address }) => ({
        ...address,
        networkInterface,
        place: describeAddressPlace({ scope: address.scope, networkInterface, evidence }),
        // An IPv6 address often comes with a whole range, of which only the addresses in use are on the list.
        range:
          address.scope === 'public' && address.family === 'ipv6' && prefix !== null
            ? networkOf(address.address, prefix)
            : null,
        reverseLookedUpAt: reverseLookedUpAt && formatMoment(reverseLookedUpAt),
        lastSeenAt: lastSeenAt && formatMoment(lastSeenAt),
      })),
    children: database
      .select({
        id: machine.id,
        name: machine.name,
        identifier: machine.identifier,
        providerLabel: machine.providerLabel,
        threads: machine.threads,
        ramMb: machine.ramMb,
        diskTotalGb: machine.diskTotalGb,
      })
      .from(machine)
      .where(isInside)
      .orderBy(asc(machine.name), asc(machine.providerLabel))
      .all()
      .map((child) => ({ ...child, addresses: addressesOf.get(child.id) ?? [] })),
  };
}

export type MachinePage = NonNullable<ReturnType<typeof readMachine>>;
export type AddressRow = MachinePage['addresses'][number];
