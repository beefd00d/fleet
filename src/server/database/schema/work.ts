import { sql } from 'drizzle-orm';
import { check, index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import type { JsonValue } from '../../../shared/documents';
import { jobStatuses, jobStepStatuses, scheduleRunResults } from '../../../shared/values';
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
    // Minutes after midnight in the configured timezone. The end may be before the start, for a window over midnight.
    windowStart: integer(),
    windowEnd: integer(),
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
  },
  (table) => [
    allowedValues('schedule_run_result_allowed', table.result, scheduleRunResults),
    index('schedule_run_task_index').on(table.taskKey, table.machineId, table.dueAt),
    index('schedule_run_due_at_index').on(table.dueAt),
  ],
);
