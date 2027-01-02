import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { JsonValue } from '../../../shared/documents';
import type { OutsideRecord } from '../../../shared/domains';
import {
  certificateDeliveryMethods,
  certificateProxies,
  certificateStatuses,
  dnsAddressModes,
  dnsChangeResults,
  dnsRecordOwners,
  httpsKeepers,
  reachKinds,
} from '../../../shared/values';
import { allowedValues, baseColumns, flag, isTrue, json, timestamp } from './columns';
import { machine, machineAddress, machineReference } from './machines';
import { service } from './services';

export const domain = sqliteTable(
  'domain',
  {
    ...baseColumns(),
    name: text().notNull().unique(),
    // The DNS provider, such as `porkbun`. Not a row of `provider`, which holds companies that rent out machines.
    provider: text().notNull(),
    isBase: flag().notNull().default(false),
    managed: flag().notNull().default(false),
    nameserversOk: flag(),
    lastSyncedAt: timestamp(),
  },
  (table) => [uniqueIndex('domain_base_unique').on(table.isBase).where(isTrue(table.isBase))],
);

export const dnsRecord = sqliteTable(
  'dns_record',
  {
    ...baseColumns(),
    domainId: text()
      .notNull()
      .references(() => domain.id, { onDelete: 'cascade' }),
    // Null until the DNS provider has confirmed the record.
    externalId: text(),
    type: text().notNull(),
    // The part before the domain. Empty for the bare domain.
    name: text().notNull(),
    content: text().notNull(),
    ttl: integer().notNull().default(600),
    prio: integer(),
    owner: text({ enum: dnsRecordOwners }).notNull(),
    machineId: text().references(() => machine.id, { onDelete: 'restrict' }),
    addressMode: text({ enum: dnsAddressModes }),
    machineAddressId: text().references(() => machineAddress.id, { onDelete: 'restrict' }),
    groupId: text(),
    reach: text({ enum: reachKinds }),
    runsOnMachineId: text().references(() => machine.id, { onDelete: 'set null' }),
    serviceId: text().references(() => service.id, { onDelete: 'set null' }),
    purpose: text(),
    // Who takes care of HTTPS: a value of `httpsKeepers`. Null for a record that is no site.
    https: text({ enum: httpsKeepers }),
    // What is at the provider, when that differs from what Fleet saved. Null when it does not. Only for `owner` fleet.
    outside: json<OutsideRecord>(),
    lastSyncedAt: timestamp(),
  },
  (table) => [
    allowedValues('dns_record_owner_allowed', table.owner, dnsRecordOwners),
    allowedValues('dns_record_address_mode_allowed', table.addressMode, dnsAddressModes),
    allowedValues('dns_record_reach_allowed', table.reach, reachKinds),
    check('dns_record_machine_has_mode', sql`(${table.machineId} is null) = (${table.addressMode} is null)`),
    check(
      'dns_record_specific_has_address',
      sql`(${table.addressMode} is 'specific') = (${table.machineAddressId} is not null)`,
    ),
    uniqueIndex('dns_record_external_unique').on(table.domainId, table.externalId),
    index('dns_record_name_index').on(table.domainId, table.name),
    index('dns_record_group_index').on(table.groupId),
    index('dns_record_machine_index').on(table.machineId),
    index('dns_record_machine_address_index').on(table.machineAddressId),
    index('dns_record_runs_on_index').on(table.runsOnMachineId),
    index('dns_record_service_index').on(table.serviceId),
  ],
);

/** History of DNS changes, also used for undo. */
export const dnsChange = sqliteTable(
  'dns_change',
  {
    ...baseColumns(),
    // Null after the record was deleted. `before` and `after` still say what it was.
    dnsRecordId: text().references(() => dnsRecord.id, { onDelete: 'set null' }),
    domainId: text()
      .notNull()
      .references(() => domain.id, { onDelete: 'cascade' }),
    before: json<JsonValue>(),
    after: json<JsonValue>(),
    reason: text(),
    // The same for all changes that were saved together, so that they are undone together.
    saveId: text(),
    actor: text().notNull(),
    changedAt: timestamp().notNull(),
    result: text({ enum: dnsChangeResults }).notNull(),
  },
  (table) => [
    allowedValues('dns_change_result_allowed', table.result, dnsChangeResults),
    index('dns_change_record_index').on(table.dnsRecordId, table.changedAt),
    index('dns_change_domain_index').on(table.domainId, table.changedAt),
    index('dns_change_save_index').on(table.saveId),
  ],
);

/** The private key is in an encrypted file, never in the database. */
export const certificate = sqliteTable(
  'certificate',
  {
    ...baseColumns(),
    names: json<string[]>().notNull(),
    isWildcard: flag().notNull().default(false),
    status: text({ enum: certificateStatuses }).notNull().default('pending'),
    issuer: text(),
    serial: text(),
    fingerprint: text(),
    issuedAt: timestamp(),
    expiresAt: timestamp(),
    renewAt: timestamp(),
    lastError: text(),
    // Since the last one that worked. In the database, so that a restart forgets none.
    failedAttempts: integer().notNull().default(0),
  },
  (table) => [allowedValues('certificate_status_allowed', table.status, certificateStatuses)],
);

export const certificateTarget = sqliteTable(
  'certificate_target',
  {
    ...baseColumns(),
    certificateId: text()
      .notNull()
      .references(() => certificate.id, { onDelete: 'cascade' }),
    machineId: machineReference(),
    method: text({ enum: certificateDeliveryMethods }).notNull(),
    // Which one to reload, for the method `files`.
    proxy: text({ enum: certificateProxies }),
    externalId: text(),
    deliveredFingerprint: text(),
    deliveredAt: timestamp(),
    verifiedAt: timestamp(),
    // Of the delivery. What went wrong with the certificate itself is in `certificate.last_error`.
    lastError: text(),
  },
  (table) => [
    allowedValues('certificate_target_method_allowed', table.method, certificateDeliveryMethods),
    uniqueIndex('certificate_target_unique').on(table.certificateId, table.machineId, table.method),
    index('certificate_target_machine_index').on(table.machineId),
  ],
);
