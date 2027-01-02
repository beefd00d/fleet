import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import {
  describeAddressPlace,
  diskSectionSchema,
  filesystemSectionSchema,
  findSetupExclusion,
  isProxmoxNode,
  isServer,
  isTrueNas,
  type MachineDetails,
} from '../../shared';
import { readKernel } from '../detection/readKernel';
import { readSection } from '../detection/readSection';
import type { Database, Reader } from '../database/connection';
import {
  addressLookup,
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
import { listNamesOfMachine } from '../dns/recordAddresses';
import { formatMoment } from '../formatMoment';
import { describeHomePorts, describeNetworkCheck } from '../home/homeSnapshots';
import { networkOf } from './addressScope';
import { getWebSettings } from '../settings';
import { findHostingChangeProblem } from './changeHosting';
import { listPossibleKinds } from './changeMachine';
import { describeStorage } from './describeStorage';
import { readMainRoleCode } from './mainRole';
import { readMonitoring } from './monitoring';
import { listGuests, readProxmoxFacts } from './proxmoxFacts';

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
    return 'Proxmox runs on this machine, but it has a different main role. Give it the main role Proxmox node to see its virtual machines and containers';
  }
  if (isNode && wasRead && !hasProxmox) {
    return 'The main role of this machine is Proxmox node, but Fleet has not found Proxmox on it';
  }
  return null;
}

/** Everything the page of one machine shows. */
export function readMachine(database: Database, machineId: string) {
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
      detectedLocationSource: machine.detectedLocationSource,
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
    })
    .from(machine)
    .leftJoin(location, eq(machine.locationId, location.id))
    .where(eq(machine.id, machineId))
    .get();
  const details = readDetails(database, machineId);
  const monitored = readMonitoring(database, { machineId }).get(machineId);
  if (!row || !details || !monitored) return null;

  const { target, updatedAt, specsDetectedAt, disks, ...values } = row;
  const filesystemSection = readSection(database, machineId, 'filesystems', filesystemSectionSchema);
  const proxmox = readProxmoxFacts(database, machineId);
  const mainRoleCode = readMainRoleCode(database, machineId);
  const isNode = isProxmoxNode(mainRoleCode);
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_ADMIN_USER: adminUser } = getWebSettings();
  const addressRows = database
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
      lookup: addressLookup,
    })
    .from(machineAddress)
    .leftJoin(addressLookup, eq(addressLookup.address, machineAddress.address))
    .where(eq(machineAddress.machineId, machineId))
    .orderBy(
      asc(machineAddress.family),
      desc(machineAddress.isPrimary),
      // 'active' comes before 'missing'.
      asc(machineAddress.status),
      asc(machineAddress.address),
    )
    .all();
  const names = listNamesOfMachine(
    database,
    machineId,
    addressRows.map(({ address }) => address),
  );
  const addresses = addressRows.map(
    ({ networkInterface, prefix, evidence, reverseLookedUpAt, lastSeenAt, lookup, ...address }) => ({
      ...address,
      names: names.byAddress.get(address.address) ?? [],
      networkInterface,
      place: describeAddressPlace({ scope: address.scope, networkInterface, evidence }),
      // An IPv6 address often comes with a whole range, of which only the addresses in use are on the list.
      range:
        address.scope === 'public' && address.family === 'ipv6' && prefix !== null
          ? networkOf(address.address, prefix)
          : null,
      reverseLookedUpAt: reverseLookedUpAt && formatMoment(reverseLookedUpAt),
      lastSeenAt: lastSeenAt && formatMoment(lastSeenAt),
      // Nothing is looked up at home, so this is from before the machine was corrected.
      lookup: lookup && row.hosting !== 'home' ? describeLookup(lookup) : null,
    }),
  );
  return {
    ...values,
    status: monitored.status,
    isDown: monitored.isDown,
    reasons: monitored.reasons,
    /** What each outside service says about it. */
    sources: monitored.sources,
    details,
    possibleKinds: listPossibleKinds(database, target),
    /** Why "Is it rented or at home?" cannot be corrected, or null. */
    hostingProblem: findHostingChangeProblem(database, target),
    isTrueNas: isTrueNas(mainRoleCode),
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
    /** Null for a machine that is no Proxmox node. */
    guests: isNode ? listGuests(database, machineId) : null,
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
    addresses,
    /** What it answers over the network. Null when Fleet does not ask it. */
    networkCheck: describeNetworkCheck(database, machineId),
    /** The open ports of its home. Null when it is not the home gateway, or before the first look. */
    homePorts: target.isHomeGateway ? describeHomePorts(database, machineId) : null,
    /** The names of services that run here, and that visitors reach through another machine. */
    namesBehindOthers: names.behindOthers,
  };
}

export type MachinePage = NonNullable<ReturnType<typeof readMachine>>;
/** What a lookup said about an address, as the page shows it. */
function describeLookup(lookup: typeof addressLookup.$inferSelect) {
  const { networkNumber, networkName, isHosting, hostingProvider, hostingRegion, hostingService } = lookup;
  const hosting = [hostingProvider, hostingRegion, hostingService].filter(Boolean).join(', ');
  return {
    network: [networkNumber, networkName].filter(Boolean).join(' ') || null,
    hosting: hosting || (isHosting ? 'a datacenter of an unknown provider' : null),
    source: lookup.source,
    lookedUpAt: formatMoment(lookup.lookedUpAt),
  };
}

export type AddressRow = MachinePage['addresses'][number];
