import { sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { Disk, GuestAddress, GuestDisk, JsonValue, WatchedFolder } from '../../../shared/documents';
import { largestSequence, smallestSequence } from '../../../shared/formats';
import {
  addressEvidences,
  addressFamilies,
  addressScopes,
  addressStatuses,
  discoveredItemStatuses,
  fleetKeyTypes,
  guideStepStatuses,
  guestKinds,
  hostingKinds,
  linkMatchMethods,
  lookupSources,
  machineKinds,
  machineLifecycles,
  manageLevels,
  specsSources,
  sshAccessStatuses,
  sshMethods,
  trafficCountingMethods,
  valueSources,
  virtualizationKinds,
} from '../../../shared/values';
import { location, provider, role } from './catalog';
import { allowedValues, baseColumns, calendarDate, flag, isTrue, json, timestamp } from './columns';

export const machine = sqliteTable(
  'machine',
  {
    ...baseColumns(),
    name: text().unique(),
    primaryRoleId: text().references(() => role.id, { onDelete: 'restrict' }),
    locationId: text().references(() => location.id, { onDelete: 'restrict' }),
    sequence: integer(),
    identifier: text().unique(),
    kind: text({ enum: machineKinds }).notNull(),
    isCentral: flag().notNull().default(false),
    hosting: text({ enum: hostingKinds }).notNull().default('provider'),
    alwaysOn: flag().notNull().default(true),
    lifecycle: text({ enum: machineLifecycles }).notNull().default('unassigned'),
    providerId: text().references(() => provider.id, { onDelete: 'restrict' }),
    isHomeGateway: flag().notNull().default(false),
    manageLevel: text({ enum: manageLevels }).notNull().default('record'),
    tailnetName: text(),
    fqdn: text(),
    detectedLocation: text(),
    // Null for one from before this column, which DB-IP found.
    detectedLocationSource: text({ enum: lookupSources }),
    detectedNetwork: text(),
    os: text(),
    arch: text(),
    virtualization: text({ enum: virtualizationKinds }),
    purpose: text(),
    notes: text(),
    acceptsNewServices: flag().notNull().default(false),
    placementNotes: text(),
    productName: text(),
    // In cents, so that totals are exact. The spec calls this `price_amount`.
    priceCents: integer(),
    termMonths: integer(),
    renewalDate: calendarDate(),
    providerLabel: text(),
    consoleUrl: text(),

    threads: integer(),
    cpuModel: text(),
    cpuGhz: real(),
    ramMb: integer(),
    disks: json<Disk[]>(),
    diskTotalGb: integer(),
    specsSource: text({ enum: specsSources }).notNull().default('none'),
    specsDetectedAt: timestamp(),

    networkGbps: real(),
    trafficAllowanceTb: real(),
    trafficUnmetered: flag().notNull().default(false),
    trafficResetDay: integer(),
    trafficCounting: text({ enum: trafficCountingMethods }).notNull().default('unknown'),
  },
  (table) => [
    allowedValues('machine_kind_allowed', table.kind, machineKinds),
    allowedValues('machine_hosting_allowed', table.hosting, hostingKinds),
    allowedValues('machine_lifecycle_allowed', table.lifecycle, machineLifecycles),
    allowedValues('machine_manage_level_allowed', table.manageLevel, manageLevels),
    allowedValues('machine_virtualization_allowed', table.virtualization, virtualizationKinds),
    allowedValues('machine_specs_source_allowed', table.specsSource, specsSources),
    allowedValues('machine_traffic_counting_allowed', table.trafficCounting, trafficCountingMethods),
    check(
      'machine_name_format',
      sql`${table.name} glob '[a-z]*' and ${table.name} not glob '*[^a-z0-9-]*' and length(${table.name}) between 2 and 63`,
    ),
    check(
      'machine_identifier_format',
      sql`${table.identifier} glob '[a-z][a-z][a-z][0-9][0-9].[a-z0-9][a-z0-9][a-z0-9]'`,
    ),
    check(
      'machine_sequence_range',
      sql`${table.sequence} between ${sql.raw(String(smallestSequence))} and ${sql.raw(String(largestSequence))}`,
    ),
    check(
      'machine_identifier_complete',
      sql`(${table.identifier} is null and ${table.sequence} is null) or (${table.identifier} is not null and ${table.sequence} is not null and ${table.primaryRoleId} is not null and ${table.locationId} is not null)`,
    ),
    check(
      'machine_assigned_complete',
      sql`${table.lifecycle} = 'unassigned' or (${table.name} is not null and ${table.locationId} is not null and (${table.primaryRoleId} is not null or ${table.kind} = 'network_device'))`,
    ),
    check('machine_central_not_retired', sql`not (${table.isCentral} = 1 and ${table.lifecycle} = 'retired')`),
    check('machine_home_gateway_at_home', sql`${table.isHomeGateway} = 0 or ${table.hosting} = 'home'`),
    check(
      'machine_unmetered_has_no_allowance',
      sql`${table.trafficUnmetered} = 0 or ${table.trafficAllowanceTb} is null`,
    ),
    check('machine_traffic_reset_day_range', sql`${table.trafficResetDay} between 1 and 31`),
    check('machine_price_not_negative', sql`${table.priceCents} >= 0`),
    check('machine_term_positive', sql`${table.termMonths} > 0`),
    uniqueIndex('machine_central_unique').on(table.isCentral).where(isTrue(table.isCentral)),
    uniqueIndex('machine_sequence_unique').on(table.primaryRoleId, table.locationId, table.sequence),
    index('machine_location_index').on(table.locationId),
    index('machine_provider_index').on(table.providerId),
  ],
);

/** Identifiers that a machine had before. They are never given out again, also after the machine is deleted. */
export const identifierHistory = sqliteTable(
  'identifier_history',
  {
    ...baseColumns(),
    machineId: text().references(() => machine.id, { onDelete: 'set null' }),
    identifier: text().notNull().unique(),
    changedAt: timestamp().notNull(),
  },
  (table) => [index('identifier_history_machine_index').on(table.machineId)],
);

export const tag = sqliteTable('tag', {
  ...baseColumns(),
  name: text().notNull().unique(),
});

/** Additional roles. The primary role is on `machine` and is not repeated here. */
export const machineRole = sqliteTable(
  'machine_role',
  {
    ...baseColumns(),
    machineId: machineReference(),
    roleId: text()
      .notNull()
      .references(() => role.id, { onDelete: 'restrict' }),
  },
  (table) => [
    uniqueIndex('machine_role_unique').on(table.machineId, table.roleId),
    index('machine_role_role_index').on(table.roleId),
  ],
);

export const machineTag = sqliteTable(
  'machine_tag',
  {
    ...baseColumns(),
    machineId: machineReference(),
    tagId: text()
      .notNull()
      .references(() => tag.id, { onDelete: 'cascade' }),
  },
  (table) => [
    uniqueIndex('machine_tag_unique').on(table.machineId, table.tagId),
    index('machine_tag_tag_index').on(table.tagId),
  ],
);

export const machineAddress = sqliteTable(
  'machine_address',
  {
    ...baseColumns(),
    machineId: machineReference(),
    address: text().notNull(),
    family: text({ enum: addressFamilies }).notNull(),
    scope: text({ enum: addressScopes }).notNull(),
    interface: text(),
    prefix: integer(),
    label: text(),
    isPrimary: flag().notNull().default(false),
    source: text({ enum: valueSources }).notNull(),
    status: text({ enum: addressStatuses }).notNull().default('active'),
    firstSeenAt: timestamp().notNull(),
    lastSeenAt: timestamp(),
    // Not checked by the database: see "Migrations" in docs/data-model.md.
    evidence: text({ enum: addressEvidences }),
    // Null when no lookup has been answered yet. An empty list means that the address has no name.
    reverseNames: json<string[]>(),
    reverseLookedUpAt: timestamp(),
  },
  (table) => [
    allowedValues('machine_address_family_allowed', table.family, addressFamilies),
    allowedValues('machine_address_scope_allowed', table.scope, addressScopes),
    allowedValues('machine_address_source_allowed', table.source, valueSources),
    allowedValues('machine_address_status_allowed', table.status, addressStatuses),
    check(
      'machine_address_prefix_range',
      sql`${table.prefix} between 0 and case ${table.family} when 'ipv4' then 32 else 128 end`,
    ),
    uniqueIndex('machine_address_unique').on(table.machineId, table.address),
    uniqueIndex('machine_address_primary_unique')
      .on(table.machineId, table.family, table.scope)
      .where(isTrue(table.isPrimary)),
    uniqueIndex('machine_address_public_unique')
      .on(table.address)
      .where(sql`${table.scope} = 'public' and ${table.status} = 'active'`),
    index('machine_address_address_index').on(table.address),
  ],
);

/**
 * What iplocate.io last said about an address, or the network that GeoLite2 has for one without an answer of iplocate.io. Not a part of
 * `machine_address`, because an address is looked up before its machine is added. Empty with DB-IP alone.
 */
export const addressLookup = sqliteTable('address_lookup', {
  ...baseColumns(),
  address: text().notNull().unique(),
  source: text({ enum: lookupSources }).notNull(),
  country: text(),
  region: text(),
  city: text(),
  networkNumber: text(),
  networkName: text(),
  isHosting: flag(),
  hostingProvider: text(),
  hostingRegion: text(),
  hostingService: text(),
  lookedUpAt: timestamp().notNull(),
});

/** How Fleet logs in. Holds no secrets. */
export const sshAccess = sqliteTable(
  'ssh_access',
  {
    ...baseColumns(),
    machineId: machineReference(),
    host: text().notNull(),
    port: integer().notNull().default(22),
    username: text().notNull(),
    method: text({ enum: sshMethods }).notNull(),
    hostKey: text(),
    status: text({ enum: sshAccessStatuses }).notNull().default('untested'),
  },
  (table) => [
    allowedValues('ssh_access_method_allowed', table.method, sshMethods),
    allowedValues('ssh_access_status_allowed', table.status, sshAccessStatuses),
    check('ssh_access_port_range', sql`${table.port} between 1 and 65535`),
    uniqueIndex('ssh_access_unique').on(table.machineId, table.host, table.port, table.username),
  ],
);

export const sftpEndpoint = sqliteTable(
  'sftp_endpoint',
  {
    ...baseColumns(),
    machineId: machineReference().unique(),
    host: text().notNull(),
    port: integer().notNull().default(22),
    username: text().notNull(),
    authMethod: text({ enum: sshMethods }).notNull(),
    // Only with `fleet_key`. Only this one is offered, because a provider can count each key as a failed login.
    // Neither this nor `status` is checked by the database: see "Migrations" in docs/data-model.md.
    keyType: text({ enum: fleetKeyTypes }),
    // With `refused` and `host_key_changed` Fleet does not log in again before the owner asks for it.
    status: text({ enum: sshAccessStatuses }).notNull().default('untested'),
    hostKey: text(),
    basePath: text().notNull(),
    readOnly: flag(),
    capacityGb: integer(),
    capacitySource: text({ enum: valueSources }),
    watchedFolders: json<WatchedFolder[]>()
      .notNull()
      .$defaultFn(() => []),
  },
  (table) => [
    allowedValues('sftp_endpoint_auth_method_allowed', table.authMethod, sshMethods),
    allowedValues('sftp_endpoint_capacity_source_allowed', table.capacitySource, valueSources),
    check('sftp_endpoint_port_range', sql`${table.port} between 1 and 65535`),
  ],
);

export const integrationLink = sqliteTable(
  'integration_link',
  {
    ...baseColumns(),
    machineId: machineReference(),
    integration: text().notNull(),
    externalId: text().notNull(),
    matchMethod: text({ enum: linkMatchMethods }).notNull(),
    lastSeenAt: timestamp(),
  },
  (table) => [
    allowedValues('integration_link_match_method_allowed', table.matchMethod, linkMatchMethods),
    uniqueIndex('integration_link_external_unique').on(table.integration, table.externalId),
    index('integration_link_machine_index').on(table.machineId),
  ],
);

/** The latest answer of an integration about a machine, overwritten on each poll. */
export const snapshot = sqliteTable(
  'snapshot',
  {
    ...baseColumns(),
    machineId: machineReference(),
    integration: text().notNull(),
    payload: json<JsonValue>().notNull(),
    fetchedAt: timestamp().notNull(),
  },
  (table) => [uniqueIndex('snapshot_unique').on(table.machineId, table.integration)],
);

/** A virtual machine or container of a Proxmox node, as the node describes it. The owner enters nothing about it. */
export const guest = sqliteTable(
  'guest',
  {
    ...baseColumns(),
    nodeId: machineReference(),
    /** The VMID. Proxmox gives the number of a deleted guest to a new one. */
    number: integer().notNull(),
    kind: text({ enum: guestKinds }).notNull(),
    name: text(),
    state: text().notNull(),
    isTemplate: flag().notNull(),
    // Null for a container that may use all of them.
    cores: integer(),
    ramMb: integer(),
    disks: json<GuestDisk[]>().notNull(),
    diskTotalGb: integer(),
    bridges: json<string[]>().notNull(),
    addresses: json<GuestAddress[]>().notNull(),
    firstSeenAt: timestamp().notNull(),
    lastSeenAt: timestamp().notNull(),
    /** When the node no longer had it. The row is removed some days later. */
    goneAt: timestamp(),
  },
  (table) => [
    allowedValues('guest_kind_allowed', table.kind, guestKinds),
    uniqueIndex('guest_number_unique').on(table.nodeId, table.number),
  ],
);

export const discoveredItem = sqliteTable(
  'discovered_item',
  {
    ...baseColumns(),
    integration: text().notNull(),
    externalId: text().notNull(),
    payload: json<JsonValue>().notNull(),
    status: text({ enum: discoveredItemStatuses }).notNull().default('new'),
  },
  (table) => [
    allowedValues('discovered_item_status_allowed', table.status, discoveredItemStatuses),
    uniqueIndex('discovered_item_unique').on(table.integration, table.externalId),
  ],
);

export const trafficPeriod = sqliteTable(
  'traffic_period',
  {
    ...baseColumns(),
    machineId: machineReference(),
    periodStart: timestamp().notNull(),
    periodEnd: timestamp().notNull(),
    bytesIn: integer().notNull().default(0),
    bytesOut: integer().notNull().default(0),
    complete: flag().notNull().default(false),
  },
  (table) => [
    check('traffic_period_order', sql`${table.periodEnd} > ${table.periodStart}`),
    check('traffic_period_not_negative', sql`${table.bytesIn} >= 0 and ${table.bytesOut} >= 0`),
    uniqueIndex('traffic_period_unique').on(table.machineId, table.periodStart),
  ],
);

export const trafficCounter = sqliteTable(
  'traffic_counter',
  {
    ...baseColumns(),
    machineId: machineReference(),
    interface: text().notNull(),
    lastRxBytes: integer().notNull(),
    lastTxBytes: integer().notNull(),
    readAt: timestamp().notNull(),
  },
  (table) => [uniqueIndex('traffic_counter_unique').on(table.machineId, table.interface)],
);

export const guideProgress = sqliteTable(
  'guide_progress',
  {
    ...baseColumns(),
    machineId: machineReference(),
    guide: text().notNull(),
    guideVersion: text().notNull(),
    step: text().notNull(),
    status: text({ enum: guideStepStatuses }).notNull().default('open'),
    overrideReason: text(),
    completedAt: timestamp(),
  },
  (table) => [
    allowedValues('guide_progress_status_allowed', table.status, guideStepStatuses),
    check(
      'guide_progress_override_reason',
      sql`${table.status} <> 'overridden' or ${table.overrideReason} is not null`,
    ),
    uniqueIndex('guide_progress_unique').on(table.machineId, table.guide, table.step),
  ],
);

/** For a table whose rows belong to one machine and go away with it. */
export function machineReference() {
  return text()
    .notNull()
    .references(() => machine.id, { onDelete: 'cascade' });
}
