import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { CheckDifference } from '../../../shared/checks';
import type { BenchmarkMachine, JsonValue, WaitingPackage } from '../../../shared/documents';
import {
  benchmarkStatuses,
  benchmarkTriggers,
  checkSeverities,
  checkStatuses,
  expectationAuthors,
  firewallTypes,
  systemSections,
} from '../../../shared/values';
import { allowedValues, baseColumns, calendarDate, flag, json, timestamp } from './columns';
import { machine, machineReference } from './machines';

export const expectedState = sqliteTable(
  'expected_state',
  {
    ...baseColumns(),
    machineId: machineReference(),
    checkKey: text().notNull(),
    expected: json<JsonValue>().notNull(),
    setBy: text({ enum: expectationAuthors }).notNull(),
    reason: text(),
  },
  (table) => [
    allowedValues('expected_state_set_by_allowed', table.setBy, expectationAuthors),
    uniqueIndex('expected_state_unique').on(table.machineId, table.checkKey),
  ],
);

/** The latest result of each check. Changes also go to `event`. */
export const checkResult = sqliteTable(
  'check_result',
  {
    ...baseColumns(),
    machineId: machineReference(),
    checkKey: text().notNull(),
    status: text({ enum: checkStatuses }).notNull(),
    severity: text({ enum: checkSeverities }).notNull(),
    actual: json<JsonValue>(),
    firstSeenAt: timestamp().notNull(),
    checkedAt: timestamp().notNull(),
    differences: json<CheckDifference[]>(),
    /** Since when the check cannot run. Null while it can. */
    unknownSince: timestamp(),
    // What the check found before it could not run any more, so that a failed login hides no open finding. Not checked by
    // the database: see "Migrations" in docs/data-model.md.
    lastKnownStatus: text({ enum: checkStatuses }),
    lastKnownSeverity: text({ enum: checkSeverities }),
  },
  (table) => [
    allowedValues('check_result_status_allowed', table.status, checkStatuses),
    allowedValues('check_result_severity_allowed', table.severity, checkSeverities),
    uniqueIndex('check_result_unique').on(table.machineId, table.checkKey),
  ],
);

/** One row for each version of a section, so that the current one is the row with the newest `lastSeenAt`. */
export const systemDetails = sqliteTable(
  'system_details',
  {
    ...baseColumns(),
    machineId: machineReference(),
    section: text({ enum: systemSections }).notNull(),
    data: json<JsonValue>().notNull(),
    hash: text().notNull(),
    firstSeenAt: timestamp().notNull(),
    lastSeenAt: timestamp().notNull(),
  },
  (table) => [
    allowedValues('system_details_section_allowed', table.section, systemSections),
    // Not unique on the hash: a section can change and later change back.
    uniqueIndex('system_details_unique').on(table.machineId, table.section, table.firstSeenAt),
  ],
);

export const firewallState = sqliteTable(
  'firewall_state',
  {
    ...baseColumns(),
    machineId: machineReference().unique(),
    type: text({ enum: firewallTypes }).notNull(),
    active: flag(),
    startsOnBoot: flag(),
    defaultIn: text(),
    defaultOut: text(),
    logging: text(),
    rules: json<JsonValue[]>()
      .notNull()
      .$defaultFn(() => []),
    dockerRulesPresent: flag(),
    /** Whether the firewall covers IPv6 too. */
    ipv6: flag(),
    checkedAt: timestamp().notNull(),
  },
  (table) => [allowedValues('firewall_state_type_allowed', table.type, firewallTypes)],
);

/** Kept for ever, also after the machine is deleted. */
export const benchmarkRun = sqliteTable(
  'benchmark_run',
  {
    ...baseColumns(),
    machineId: text().references(() => machine.id, { onDelete: 'set null' }),
    startedAt: timestamp().notNull(),
    finishedAt: timestamp(),
    trigger: text({ enum: benchmarkTriggers }).notNull(),
    // Null while it runs.
    status: text({ enum: benchmarkStatuses }),
    skipReason: text(),
    testVersion: text().notNull(),
    toolVersions: json<Record<string, string>>(),
    loadBefore: real(),
    stealPercent: real(),
    results: json<JsonValue>(),
    machineThen: json<BenchmarkMachine>().notNull(),
  },
  (table) => [
    allowedValues('benchmark_run_trigger_allowed', table.trigger, benchmarkTriggers),
    allowedValues('benchmark_run_status_allowed', table.status, benchmarkStatuses),
    index('benchmark_run_machine_index').on(table.machineId, table.startedAt),
  ],
);

/** One row for each disk and day. */
export const diskHealth = sqliteTable(
  'disk_health',
  {
    ...baseColumns(),
    machineId: machineReference(),
    device: text().notNull(),
    // Empty when the disk reports none. Not null, because the unique index would treat every null as different.
    serial: text().notNull().default(''),
    model: text(),
    kind: text(),
    smartOk: flag(),
    wearPercent: real(),
    mediaErrors: integer(),
    reallocated: integer(),
    /** Sectors that the disk could not read and has not replaced yet. */
    pendingSectors: integer(),
    temperatureC: real(),
    powerOnHours: integer(),
    errorLogCount: integer(),
    lastSelfTest: json<JsonValue>(),
    checkedOn: calendarDate().notNull(),
    checkedAt: timestamp().notNull(),
  },
  (table) => [uniqueIndex('disk_health_unique').on(table.machineId, table.device, table.serial, table.checkedOn)],
);

export const updateState = sqliteTable('update_state', {
  ...baseColumns(),
  machineId: machineReference().unique(),
  securityCount: integer(),
  otherCount: integer(),
  packages: json<WaitingPackage[]>()
    .notNull()
    .$defaultFn(() => []),
  restartNeeded: flag(),
  restartReasons: json<string[]>()
    .notNull()
    .$defaultFn(() => []),
  listsRefreshedAt: timestamp(),
  lastAutoRunAt: timestamp(),
  lastAutoResult: text(),
  newRelease: text(),
  supportEnds: calendarDate(),
  /** Names of the packages that somebody holds back on the machine. */
  heldPackages: json<string[]>(),
  /** Security updates that need a paid plan, such as Ubuntu Pro. */
  paidPlanCount: integer(),
  restartNeededSince: timestamp(),
  /** The last run of the automatic updates that worked. One that fails every day has a new `last_auto_run_at` each time. */
  lastAutoSuccessAt: timestamp(),
  checkedAt: timestamp().notNull(),
});
