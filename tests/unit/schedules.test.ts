import { eq } from 'drizzle-orm';
import { expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { schedule, scheduleRun } from '../../src/server/database/schema';
import {
  addMissingSchedules,
  failInterruptedRuns,
  findDueTasks,
  removeOldRuns,
  runScheduledTask,
} from '../../src/server/schedules/schedules';
import { createDatabase } from '../testDatabase';

const hours = 3_600_000;
const { signal } = new AbortController();

async function prepareSchedules() {
  const database = await createDatabase();
  addMissingSchedules(database);
  return database;
}

/** Without the monthly task, because the day of the test would decide whether it is due. */
const findDue = (database: Database, now?: Date) =>
  findDueTasks(database, now).filter(({ taskKey }) => taskKey !== 'location_database_refresh');
const dueKeys = (database: Database, now: Date) => findDue(database, now).map(({ taskKey }) => taskKey);

it('adds each schedule once, and keeps what the owner changed', async () => {
  const database = await prepareSchedules();
  database.update(schedule).set({ enabled: false }).where(eq(schedule.taskKey, 'fleet_backup')).run();
  addMissingSchedules(database);
  const rows = database.select().from(schedule).all();
  expect(rows).toHaveLength(33);
  expect(rows.find(({ taskKey }) => taskKey === 'fleet_backup')?.enabled).toBe(false);
  expect(dueKeys(database, new Date(Date.now() + 48 * hours)).sort()).toEqual([
    'daily_summary',
    'dokploy_read',
    'domains_read',
    'fleet_release_check',
    'geolite_refresh',
    'heartbeat_send',
    'home_ports_check',
    'log_counts',
    'log_silence',
    'log_space',
    'monitors_check',
    'network_read',
    'notifications_send',
    'proxmox_refresh',
    'pulse_read',
    'specs_refresh',
    'tailscale_read',
    'truenas_read',
  ]);
});

it('starts a task that was missed for days once', async () => {
  const database = await prepareSchedules();
  expect(dueKeys(database, new Date())).toEqual([]);
  const createdAt = new Date(Date.now() - 240 * hours);
  database.update(schedule).set({ createdAt, updatedAt: createdAt }).run();
  const due = findDue(database);
  expect(due.map(({ taskKey }) => taskKey).sort()).toEqual([
    'daily_summary',
    'dokploy_read',
    'domains_read',
    'fleet_backup',
    'fleet_release_check',
    'geolite_refresh',
    'heartbeat_send',
    'home_ports_check',
    'log_counts',
    'log_silence',
    'log_space',
    'monitors_check',
    'network_read',
    'notifications_send',
    'proxmox_refresh',
    'pulse_read',
    'specs_refresh',
    'tailscale_read',
    'truenas_read',
  ]);
  let runs = 0;
  for (const task of due) {
    await runScheduledTask(
      database,
      task,
      () => {
        runs += 1;
        return Promise.resolve();
      },
      signal,
    );
  }
  expect(runs).toBe(19);
  expect(findDue(database)).toEqual([]);
  expect(dueKeys(database, new Date(Date.now() + 25 * hours)).sort()).toEqual([
    'daily_summary',
    'dokploy_read',
    'domains_read',
    'fleet_backup',
    'fleet_release_check',
    'geolite_refresh',
    'heartbeat_send',
    'home_ports_check',
    'log_counts',
    'log_silence',
    'log_space',
    'monitors_check',
    'network_read',
    'notifications_send',
    'proxmox_refresh',
    'pulse_read',
    'specs_refresh',
    'tailscale_read',
    'truenas_read',
  ]);
});

it('saves a failure and does not repeat it at once', async () => {
  const database = await prepareSchedules();
  const task = { taskKey: 'fleet_backup' as const, dueAt: new Date() };
  await expect(
    runScheduledTask(database, task, () => Promise.reject(new Error('full disk')), signal),
  ).rejects.toThrow();
  expect(database.select().from(scheduleRun).all()).toMatchObject([{ result: 'failed' }]);
  expect(findDueTasks(database)).toEqual([]);
});

it('fails runs that were cut off, and removes runs older than 90 days', async () => {
  const database = await prepareSchedules();
  const old = new Date(Date.now() - 91 * 24 * hours);
  database
    .insert(scheduleRun)
    .values([
      { taskKey: 'fleet_backup', dueAt: old, startedAt: old, result: 'succeeded' },
      { taskKey: 'fleet_backup', dueAt: new Date(), startedAt: new Date(), result: 'running' },
    ])
    .run();
  failInterruptedRuns(database);
  removeOldRuns(database);
  expect(database.select().from(scheduleRun).all()).toMatchObject([{ result: 'failed' }]);
});

it('backs up once after the machine was off for longer than runs are kept', async () => {
  const database = await prepareSchedules();
  const old = new Date(Date.now() - 120 * 24 * hours);
  database.update(schedule).set({ createdAt: old, updatedAt: old }).run();
  database
    .insert(scheduleRun)
    .values({ taskKey: 'fleet_backup', dueAt: old, startedAt: old, result: 'succeeded' })
    .run();
  const [due] = findDueTasks(database).filter(({ taskKey }) => taskKey === 'fleet_backup');
  if (!due) throw new Error('Nothing is due');
  await runScheduledTask(database, due, () => Promise.resolve(), signal);
  removeOldRuns(database);
  expect(dueKeys(database, new Date()).sort()).toEqual([
    'daily_summary',
    'dokploy_read',
    'domains_read',
    'fleet_release_check',
    'geolite_refresh',
    'heartbeat_send',
    'home_ports_check',
    'log_counts',
    'log_silence',
    'log_space',
    'monitors_check',
    'network_read',
    'notifications_send',
    'proxmox_refresh',
    'pulse_read',
    'specs_refresh',
    'tailscale_read',
    'truenas_read',
  ]);
});

it('does not repeat a task that is due less often than runs are kept', async () => {
  const database = await prepareSchedules();
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * hours);
  database
    .update(schedule)
    .set({ createdAt: daysAgo(400), intervalSeconds: 200 * 24 * 3600 })
    .where(eq(schedule.taskKey, 'fleet_release_check'))
    .run();
  database
    .insert(scheduleRun)
    .values(
      [300, 100].map((days) => ({
        taskKey: 'fleet_release_check',
        dueAt: daysAgo(days),
        startedAt: daysAgo(days),
        result: 'succeeded' as const,
      })),
    )
    .run();
  removeOldRuns(database);
  expect(database.select().from(scheduleRun).all()).toHaveLength(1);
  expect(dueKeys(database, new Date())).not.toContain('fleet_release_check');
});
