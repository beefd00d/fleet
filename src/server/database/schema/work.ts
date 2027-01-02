import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { DurationBuckets, RunTimings } from '../../../shared/diagnostics';
import type { JsonValue } from '../../../shared/documents';
import type { Deliveries, ToldFinding } from '../../../shared/notifications';
import {
  checkSeverities,
  jobStatuses,
  jobStepStatuses,
  notificationKinds,
  pollStates,
  scheduleRunResults,
} from '../../../shared/values';
import { allowedValues, baseColumns, flag, json, timestamp } from './columns';
import { machine } from './machines';

export const job = sqliteTable(
  'job',
  {
    ...baseColumns(),
    // Null for a job that is not about one machine, such as Fleet's own backup.
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    type: text().notNull(),
    status: text({ enum: jobStatuses }).notNull().default('queued'),
    // Never a secret.
    parameters: json<{ [key: string]: JsonValue }>()
      .notNull()
      .$defaultFn(() => ({})),
    /** When it was last put into the queue, also to run again. Null for a job of an older version, of which nobody knows. */
    queuedAt: timestamp().$defaultFn(() => new Date()),
    startedAt: timestamp(),
    finishedAt: timestamp(),
  },
  (table) => [
    allowedValues('job_status_allowed', table.status, jobStatuses),
    // Two jobs on one machine would share its automatic undo. See decision 27.
    uniqueIndex('job_running_machine_unique')
      .on(table.machineId)
      .where(sql`${table.status} = 'running'`),
    index('job_status_index').on(table.status, table.createdAt),
    index('job_machine_index').on(table.machineId, table.createdAt),
  ],
);

export const jobStep = sqliteTable(
  'job_step',
  {
    ...baseColumns(),
    jobId: text()
      .notNull()
      .references(() => job.id, { onDelete: 'cascade' }),
    order: integer().notNull(),
    key: text().notNull(),
    status: text({ enum: jobStepStatuses }).notNull().default('pending'),
    output: text().notNull().default(''),
    error: text(),
    startedAt: timestamp(),
    finishedAt: timestamp(),
  },
  (table) => [
    allowedValues('job_step_status_allowed', table.status, jobStepStatuses),
    uniqueIndex('job_step_order_unique').on(table.jobId, table.order),
    uniqueIndex('job_step_key_unique').on(table.jobId, table.key),
    // Has all that the diagnostics count, so that they do not read past the output, which comes before the times in a row.
    index('job_step_times_index').on(table.jobId, table.key, table.status, table.startedAt, table.finishedAt),
  ],
);

/** Every change and action. Rows are only ever added: see `triggers.ts`. */
export const event = sqliteTable(
  'event',
  {
    ...baseColumns(),
    machineId: text().references(() => machine.id, { onDelete: 'set null' }),
    type: text().notNull(),
    message: text().notNull(),
    actor: text().notNull(),
  },
  (table) => [
    index('event_machine_index').on(table.machineId, table.createdAt),
    index('event_created_at_index').on(table.createdAt),
  ],
);

export const schedule = sqliteTable(
  'schedule',
  {
    ...baseColumns(),
    taskKey: text().notNull(),
    // Null for the default that applies to every machine without its own row.
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    enabled: flag().notNull().default(true),
    intervalSeconds: integer(),
    cronExpression: text(),
    // Minutes after midnight in UTC, as the cron expression. The end may be before the start, for a window over midnight.
    windowStart: integer(),
    windowEnd: integer(),
    // Only for a schedule that the machine keeps itself, such as the one of its automatic updates.
    appliedAt: timestamp(),
    applyProblem: text(),
  },
  (table) => [
    check('schedule_one_timing', sql`(${table.intervalSeconds} is null) <> (${table.cronExpression} is null)`),
    check('schedule_interval_positive', sql`${table.intervalSeconds} > 0`),
    check('schedule_window_complete', sql`(${table.windowStart} is null) = (${table.windowEnd} is null)`),
    check(
      'schedule_window_range',
      sql`${table.windowStart} between 0 and 1439 and ${table.windowEnd} between 0 and 1439`,
    ),
    uniqueIndex('schedule_machine_unique').on(table.taskKey, table.machineId),
    // SQLite treats every null as different, so the index above does not cover the defaults.
    uniqueIndex('schedule_default_unique')
      .on(table.taskKey)
      .where(sql`${table.machineId} is null`),
  ],
);

/** Kept for 90 days. */
export const scheduleRun = sqliteTable(
  'schedule_run',
  {
    ...baseColumns(),
    taskKey: text().notNull(),
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    dueAt: timestamp().notNull(),
    startedAt: timestamp(),
    finishedAt: timestamp(),
    result: text({ enum: scheduleRunResults }),
    skipReason: text(),
    /** What the other columns do not say about its time. Never a text of a machine. */
    timings: json<RunTimings>(),
  },
  (table) => [
    allowedValues('schedule_run_result_allowed', table.result, scheduleRunResults),
    index('schedule_run_task_index').on(table.taskKey, table.machineId, table.dueAt),
    index('schedule_run_due_at_index').on(table.dueAt),
    index('schedule_run_started_at_index').on(table.startedAt),
    // Has all that the diagnostics count, in the same spelling as `describeView`, so that they read no row. See "The graphs of Diagnostics".
    index('schedule_run_times_index').on(
      table.taskKey,
      table.startedAt,
      table.machineId,
      table.result,
      table.finishedAt,
      table.dueAt,
      sql`${table.timings} ->> '$.waited'`,
      sql`${table.timings} ->> '$.waits.limit'`,
      sql`${table.timings} ->> '$.isCutOff'`,
    ),
  ],
);

/** What the polls that started within an hour took, in milliseconds. One row for each, because they run up to 120 times in it. Kept for 90 days. */
export const pollHour = sqliteTable(
  'poll_hour',
  {
    ...baseColumns(),
    taskKey: text().notNull(),
    /** When it begins, in UTC. */
    hour: timestamp().notNull(),
    /** All of them, also those that were skipped or interrupted, which count in no other column but the last two. */
    runs: integer().notNull(),
    succeededRuns: integer().notNull(),
    failedRuns: integer().notNull(),
    succeededTime: integer().notNull(),
    failedTime: integer().notNull(),
    /** Zero without a run. */
    slowestSucceeded: integer().notNull(),
    slowestFailed: integer().notNull(),
    succeededBuckets: json<DurationBuckets>().notNull(),
    failedBuckets: json<DurationBuckets>().notNull(),
    lastAt: timestamp().notNull(),
    lastState: text({ enum: pollStates }).notNull(),
  },
  (table) => [
    allowedValues('poll_hour_last_state_allowed', table.lastState, pollStates),
    uniqueIndex('poll_hour_unique').on(table.taskKey, table.hour),
  ],
);

/** A task that must run soon, whatever its schedule says. The row goes away when the run starts. */
export const taskRequest = sqliteTable(
  'task_request',
  {
    ...baseColumns(),
    taskKey: text().notNull(),
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    requestedAt: timestamp().notNull(),
    actor: text().notNull(),
  },
  (table) => [
    uniqueIndex('task_request_machine_unique').on(table.taskKey, table.machineId),
    // As for the defaults of `schedule`.
    uniqueIndex('task_request_fleet_unique')
      .on(table.taskKey)
      .where(sql`${table.machineId} is null`),
  ],
);

/** What waits to be sent to the owner, and what was sent. */
export const notification = sqliteTable(
  'notification',
  {
    ...baseColumns(),
    /** The same finding gets the same key, so that it is sent once. */
    dedupeKey: text().notNull().unique(),
    kind: text({ enum: notificationKinds }).notNull(),
    /** Decides how loud it is. Null when it is about no finding. */
    severity: text({ enum: checkSeverities }),
    machineId: text().references(() => machine.id, { onDelete: 'set null' }),
    title: text().notNull(),
    body: text().notNull(),
    nextAttemptAt: timestamp().notNull(),
    sentAt: timestamp(),
    attempts: integer().notNull().default(0),
    lastError: text(),
    /** Which address has it already, or may have it. Null when none has, and once Fleet is done with the message. */
    deliveries: json<Deliveries>(),
    /** The findings of checks that it is about. Null for every other message. */
    findings: json<ToldFinding[]>(),
    /** These two are only about the panel. The sender does not look at them. */
    readAt: timestamp(),
    dismissedAt: timestamp(),
  },
  (table) => [
    allowedValues('notification_kind_allowed', table.kind, notificationKinds),
    allowedValues('notification_severity_allowed', table.severity, checkSeverities),
    index('notification_waiting_index')
      .on(table.nextAttemptAt)
      .where(sql`${table.sentAt} is null`),
    index('notification_unread_index')
      .on(table.createdAt)
      .where(sql`${table.readAt} is null and ${table.dismissedAt} is null`),
    index('notification_machine_index').on(table.machineId),
  ],
);

/** How the last poll of an outside service went. Overwritten on each poll. */
export const integrationState = sqliteTable('integration_state', {
  ...baseColumns(),
  integration: text().notNull().unique(),
  enabled: flag().notNull().default(true),
  lastAttemptAt: timestamp(),
  lastSuccessAt: timestamp(),
  /** Why the last poll failed. Null when it worked. */
  problem: text(),
});
