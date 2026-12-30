import { asc, desc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import type { MachineDetails } from '../../shared';
import type { Database } from '../database/connection';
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
import { getWebSettings } from '../settings';
import { describeStatus } from './health';

/** A connection, or the transaction of a change. */
export type Reader = Pick<Database, 'select'>;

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

/** Everything the page of one machine shows. */
export function readMachine(database: Database, machineId: string) {
  const parent = alias(machine, 'parent');
  const row = database
    .select({
      id: machine.id,
      name: machine.name,
      identifier: machine.identifier,
      lifecycle: machine.lifecycle,
      isCentral: machine.isCentral,
      hosting: machine.hosting,
      tailnetName: machine.tailnetName,
      detectedLocation: machine.detectedLocation,
      os: machine.os,
      arch: machine.arch,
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

  const { updatedAt, specsDetectedAt, ...values } = row;
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_ADMIN_USER: adminUser } = getWebSettings();
  return {
    ...values,
    ...describeStatus(row.lifecycle),
    details,
    seenUpdatedAt: updatedAt.getTime(),
    specsDetectedAt: specsDetectedAt && formatMoment(specsDetectedAt),
    // Only over the tailnet, because that is the only way in that stays open.
    sshCommand: row.tailnetName && adminUser ? `ssh ${adminUser}@${row.tailnetName}` : null,
    hostname: row.name && baseDomain ? `${row.name}.${baseDomain}` : null,
    publicKey:
      row.lifecycle === 'awaiting_ip'
        ? (database
            .select({ key: fleetKey.publicKey, type: fleetKey.type, retiredAt: fleetKey.retiredAt })
            .from(fleetKey)
            .orderBy(asc(fleetKey.type), desc(fleetKey.createdAt))
            .all()
            .find(({ retiredAt }) => retiredAt === null)?.key ?? null)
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
      })
      .from(machineAddress)
      .where(eq(machineAddress.machineId, machineId))
      .orderBy(desc(machineAddress.scope), asc(machineAddress.family), asc(machineAddress.address))
      .all(),
    children: database
      .select({ id: machine.id, name: machine.name, identifier: machine.identifier })
      .from(machine)
      .where(eq(machine.parentId, machineId))
      .orderBy(asc(machine.name))
      .all(),
  };
}

export type MachinePage = NonNullable<ReturnType<typeof readMachine>>;
export type AddressRow = MachinePage['addresses'][number];
