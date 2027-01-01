import { sql } from 'drizzle-orm';
import { check, index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import {
  addressFamilies,
  monitorAddressFamilies,
  monitorExpectations,
  monitorStates,
  monitorTypes,
  reachKinds,
} from '../../../shared/values';
import { allowedValues, baseColumns, flag, json, timestamp } from './columns';
import { machine, machineReference } from './machines';
import { service } from './services';

export const monitor = sqliteTable(
  'monitor',
  {
    ...baseColumns(),
    name: text().notNull(),
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    serviceId: text().references(() => service.id, { onDelete: 'set null' }),
    type: text({ enum: monitorTypes }).notNull(),
    target: text().notNull(),
    port: integer(),
    addressFamily: text({ enum: monitorAddressFamilies }).notNull().default('both'),
    expect: text({ enum: monitorExpectations }).notNull().default('up'),
    // Codes or ranges, such as `200` and `200-299`.
    expectedStatus: json<string[]>(),
    followRedirects: flag().notNull().default(true),
    verifyTls: flag().notNull().default(true),
    reach: text({ enum: reachKinds }).notNull(),
    intervalSeconds: integer().notNull().default(60),
    timeoutSeconds: integer().notNull().default(10),
    failuresBeforeAlert: integer().notNull().default(2),
    enabled: flag().notNull().default(true),
    pausedUntil: timestamp(),
  },
  (table) => [
    allowedValues('monitor_type_allowed', table.type, monitorTypes),
    allowedValues('monitor_address_family_allowed', table.addressFamily, monitorAddressFamilies),
    allowedValues('monitor_expect_allowed', table.expect, monitorExpectations),
    allowedValues('monitor_reach_allowed', table.reach, reachKinds),
    check('monitor_port_range', sql`${table.port} between 1 and 65535`),
    check('monitor_tcp_has_port', sql`${table.type} <> 'tcp' or ${table.port} is not null`),
    check('monitor_closed_is_tcp', sql`${table.expect} <> 'closed' or ${table.type} = 'tcp'`),
    check('monitor_interval_minimum', sql`${table.intervalSeconds} >= 30`),
    check('monitor_limits_positive', sql`${table.timeoutSeconds} > 0 and ${table.failuresBeforeAlert} > 0`),
    index('monitor_machine_index').on(table.machineId),
    index('monitor_service_index').on(table.serviceId),
  ],
);

/** The machines a monitor is checked from. */
export const monitorLocation = sqliteTable(
  'monitor_location',
  {
    ...baseColumns(),
    monitorId: monitorReference(),
    machineId: machineReference(),
  },
  (table) => [
    uniqueIndex('monitor_location_unique').on(table.monitorId, table.machineId),
    index('monitor_location_machine_index').on(table.machineId),
  ],
);

/** How a monitor is now, one row for each address family that it checks. */
export const monitorState = sqliteTable(
  'monitor_state',
  {
    ...baseColumns(),
    monitorId: monitorReference(),
    addressFamily: text({ enum: addressFamilies }).notNull(),
    state: text({ enum: monitorStates }).notNull(),
    stateSince: timestamp().notNull(),
    /** How many times in a row most places failed. It becomes `down` only at `failuresBeforeAlert` of the monitor. */
    failuresInARow: integer().notNull().default(0),
    /** The names of the machines from which it fails now. */
    locationsFailing: json<string[]>()
      .notNull()
      .$defaultFn(() => []),
    /** Null without HTTPS, and when no certificate was seen. */
    certificateExpiresAt: timestamp(),
    checkedAt: timestamp().notNull(),
  },
  (table) => [
    allowedValues('monitor_state_address_family_allowed', table.addressFamily, addressFamilies),
    allowedValues('monitor_state_state_allowed', table.state, monitorStates),
    uniqueIndex('monitor_state_unique').on(table.monitorId, table.addressFamily),
  ],
);

/** Single results, kept for 7 days. */
export const monitorResult = sqliteTable(
  'monitor_result',
  {
    ...baseColumns(),
    monitorId: monitorReference(),
    fromMachineId: machineReference(),
    addressFamily: testedFamily(),
    // Null when the checking machine could not be reached, so that the result does not count.
    ok: flag(),
    statusCode: integer(),
    responseMs: integer(),
    error: text(),
    checkedAt: timestamp().notNull(),
  },
  (table) => [
    index('monitor_result_monitor_index').on(table.monitorId, table.checkedAt),
    index('monitor_result_checked_at_index').on(table.checkedAt),
    index('monitor_result_from_index').on(table.fromMachineId),
  ],
);

/** Results rolled up by hour, kept for 1 year. */
export const monitorResultHour = sqliteTable(
  'monitor_result_hour',
  {
    ...baseColumns(),
    monitorId: monitorReference(),
    fromMachineId: machineReference(),
    addressFamily: testedFamily(),
    hourStart: timestamp().notNull(),
    okCount: integer().notNull(),
    failedCount: integer().notNull(),
    unknownCount: integer().notNull(),
    averageResponseMs: real(),
    slowestResponseMs: integer(),
  },
  (table) => [
    uniqueIndex('monitor_result_hour_unique').on(
      table.monitorId,
      table.fromMachineId,
      table.addressFamily,
      table.hourStart,
    ),
    index('monitor_result_hour_from_index').on(table.fromMachineId),
  ],
);

/** Times in which a monitor was `down`, never those in which it was only `partial`. */
export const incident = sqliteTable(
  'incident',
  {
    ...baseColumns(),
    monitorId: monitorReference(),
    addressFamily: testedFamily(),
    startedAt: timestamp().notNull(),
    endedAt: timestamp(),
    /** The names of the machines, which stay when a machine is deleted. */
    locationsFailing: json<string[]>().notNull(),
    cause: text(),
  },
  (table) => [
    uniqueIndex('incident_open_unique')
      .on(table.monitorId, table.addressFamily)
      .where(sql`${table.endedAt} is null`),
    index('incident_monitor_index').on(table.monitorId, table.startedAt),
  ],
);

/** Not checked by the database: see "Migrations" in docs/data-model.md. */
function testedFamily() {
  return text({ enum: addressFamilies }).notNull();
}

function monitorReference() {
  return text()
    .notNull()
    .references(() => monitor.id, { onDelete: 'cascade' });
}
