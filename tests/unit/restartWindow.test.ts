import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  event,
  job,
  jobStep,
  notification,
  schedule,
  scheduleRun,
  sshAccess,
  taskRequest,
  updateState,
} from '../../src/server/database/schema';
import { cancelJob, runJobAgain, startRestart } from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs } from '../../src/server/jobs/claimJob';
import { saveJobParameters } from '../../src/server/jobs/jobParameters';
import { runTaskNow, saveSchedule } from '../../src/server/schedules/changeSchedules';
import { listMachineSchedules, listSchedules } from '../../src/server/schedules/listSchedules';
import { addMissingSchedules, requestTask } from '../../src/server/schedules/schedules';
import { findOpenWindowEnd } from '../../src/server/schedules/timing';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import type { CheckKey, Timing } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { restartInWindow } from '../../src/worker/tasks/restartInWindow';
import { expectReadableEntries } from '../readableEntries';
import { addTailscaleReading, createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const minute = 60_000;
const signal = new AbortController().signal;
/** Always open, so that the tests depend on no time of day. */
const allDay = { cronExpression: '0 0 * * *', intervalSeconds: null, windowStart: 0, windowEnd: 1439 };

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;
beforeEach(async () => {
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  // Far from midnight, whatever the time of the machine that runs the tests.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 30, 12) });
  database = await createDatabase();
  fakes = createTemporaryDirectory();
  mkdirSync(join(fakes, 'data'));
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: join(fakes, 'data'),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex@example.dev"]',
  });
  await makeMissingFleetKeys(database, settings);
  addMissingSchedules(database);
  machines = prepareMachines(database);
  machineId = addManaged('atlas');
  write('ssh', `#!/bin/sh\nhere='${fakes}'\n${fakeSsh}\n`);
  chmodSync(join(fakes, 'ssh'), 0o755);
  write('uptime', '900000');
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  database
    .update(schedule)
    .set({ ...allDay, enabled: true })
    .where(eq(schedule.taskKey, 'restart_window'))
    .run();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

/** Tells the scripts apart by what is in them. With `stuck` the machine answers and never restarts, and with `away` it does not come back. */
const fakeSsh = `for command; do :; done
input=$(cat)
case "$input" in
  *'systemctl list-units'*) echo 'service nginx.service'; echo done ;;
  *'systemctl reboot'*) if [ -e "$here/busy" ]; then echo state=busy; elif [ -e "$here/opening" ]; then echo state=refused; cat "$here/opening"; else echo boot=aaaa-1; echo state=restarting; touch "$here/sent"; fi ;;
  *boot_id*) if [ -e "$here/sent" ] && [ -e "$here/away" ]; then exit 255; fi
    if [ -e "$here/sent" ] && [ ! -e "$here/stuck" ]; then echo boot=bbbb-2; else echo boot=aaaa-1; fi; echo "uptime=$(cat "$here/uptime")" ;;
esac`;
const write = (name: string, text = '') => writeFileSync(join(fakes, name), text);
const wasSent = () => existsSync(join(fakes, 'sent'));

/** They share a main role. */
function addManaged(name: string) {
  const { id } = machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage' });
  const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
  database
    .insert(sshAccess)
    .values({ machineId: id, method: 'fleet_key', status: 'working', ...wayIn })
    .run();
  saw(id);
  addTailscaleReading(database, id);
  return id;
}

/** A full check that worked now, and what it said. */
function saw(id: string, restartNeeded: boolean | null = true) {
  const at = new Date();
  const run = { taskKey: 'full_check', dueAt: at, startedAt: at, finishedAt: at, result: 'succeeded' } as const;
  database
    .insert(scheduleRun)
    .values({ machineId: id, ...run })
    .run();
  const values = { restartNeeded, checkedAt: at };
  database
    .insert(updateState)
    .values({ machineId: id, ...values })
    .onConflictDoUpdate({ target: updateState.machineId, set: values })
    .run();
}

const open = (id = machineId) => restartInWindow({ database, settings, signal, machineId: id });
async function work() {
  const claimed = claimJob(database, Object.keys(jobDefinitions));
  if (!claimed) throw new Error('No job is ready');
  await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping: signal });
  return database.select().from(jobStep).where(eq(jobStep.jobId, claimed.id)).get();
}
const later = (milliseconds: number) => vi.setSystemTime(Date.now() + milliseconds);
const restartsTold = () => database.select().from(event).where(eq(event.type, 'machine_restarted')).all();
const messages = () => database.select().from(notification).all();

describe('the window', () => {
  const weekly: Timing = { intervalSeconds: null, cronExpression: '0 23 * * 0', windowStart: 1380, windowEnd: 60 };
  it('goes over midnight, and only that of the right day counts', () => {
    // The 3rd of January 2027 is a Sunday.
    const end = new Date(Date.UTC(2027, 0, 4, 1));
    expect(findOpenWindowEnd(weekly, new Date(Date.UTC(2027, 0, 3, 22, 59)))).toBeNull();
    expect(findOpenWindowEnd(weekly, new Date(Date.UTC(2027, 0, 3, 23)))).toEqual(end);
    expect(findOpenWindowEnd(weekly, new Date(Date.UTC(2027, 0, 4, 0, 59)))).toEqual(end);
    expect(findOpenWindowEnd(weekly, end)).toBeNull();
    expect(findOpenWindowEnd(weekly, new Date(Date.UTC(2027, 0, 4, 23, 30)))).toBeNull();
  });

  it('is needed, and nobody can ask for a run outside of it', () => {
    const target = { taskKey: 'restart_window' as const, machineId };
    const exact = { ...weekly, windowStart: null, windowEnd: null };
    expect(saveSchedule(database, { ...target, timing: exact, enabled: true }, actor)).toMatchObject({ ok: false });
    expect(saveSchedule(database, { ...target, timing: weekly, enabled: true }, actor)).toEqual({ ok: true });
    expect(runTaskNow(database, target, actor)).toMatchObject({ ok: false });
    expect(database.select().from(taskRequest).all()).toEqual([]);
  });

  it('is offered only for machines that Fleet may restart', () => {
    const { id: watched } = machines.addMachine({ name: 'watched', lifecycle: 'active', manageLevel: 'monitor' });
    const isListed = (id: string) =>
      listMachineSchedules(database, id).some(({ taskKey }) => taskKey === 'restart_window');
    expect(isListed(machineId)).toBe(true);
    expect(isListed(watched)).toBe(false);
    const shown = listSchedules(database).find(({ taskKey }) => taskKey === 'restart_window');
    expect(new Set(shown?.nextRuns.map(({ machineName }) => machineName))).toEqual(new Set(['atlas']));
  });
});

describe('a restart in the window', () => {
  it('restarts a machine that needs it, and leaves an event', async () => {
    expect(await open()).toBeUndefined();
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(wasSent()).toBe(true);
    expect(restartsTold()).toEqual([expect.objectContaining({ machineId, actor: 'fleet' })]);
    expect(messages()).toEqual([]);
  });

  it.each([
    ['needs none', () => saw(machineId, false), 'does not need a restart'],
    ['does not say whether it needs one', () => saw(machineId, null), 'does not report'],
    ['has the window off', () => database.update(schedule).set({ enabled: false }).run(), 'turned off'],
  ])('is left out when the machine %s', async (_, prepare, reason) => {
    prepare();
    expect(await open()).toEqual({ skipped: expect.stringContaining(reason) as string });
    expect(database.select().from(job).all()).toEqual([]);
  });

  it.each([
    ['ssh_logins', 'critical', true],
    ['firewall_on', 'critical', true],
    ['tailscale_connected', 'warning', true],
    ['firewall_on', 'warning', false],
  ] as [CheckKey, 'critical' | 'warning', boolean][])(
    'with an open finding %s that is %s: refused is %s',
    async (checkKey, severity, isRefused) => {
      const at = new Date();
      const difference = {
        id: 'x',
        severity,
        expected: null,
        actual: null,
        firstSeenAt: at.toISOString(),
        meaning: '',
      };
      database
        .insert(checkResult)
        // Also when the check cannot look any more.
        .values({
          machineId,
          checkKey,
          status: 'unknown',
          severity,
          firstSeenAt: at,
          checkedAt: at,
          differences: [difference],
        })
        .run();
      const outcome = await open();
      expect(outcome === undefined).toBe(!isRefused);
      if (isRefused) expect(outcome).toEqual({ skipped: expect.stringContaining('might not be reachable') as string });
    },
  );

  it.each([
    ['isCentral', { isCentral: true }],
    ['watched', { manageLevel: 'monitor' }],
    ['TrueNAS', { kind: 'dedicated', primaryRoleId: 'nas' }],
    ['network device', { kind: 'network_device' }],
  ] as const)('never happens on a machine that Fleet must not change: %s', async (_, values) => {
    const primaryRoleId = 'primaryRoleId' in values ? { primaryRoleId: machines.trueNas.id } : {};
    const { id } = machines.addMachine({
      name: 'cobalt',
      lifecycle: 'active',
      manageLevel: 'manage',
      ...values,
      ...primaryRoleId,
    });
    saw(id);
    expect(await open(id)).toEqual({ skipped: expect.any(String) as string });
  });

  it('is judged again when its turn comes, and does not begin after the window', async () => {
    await open();
    saw(machineId, false);
    expect(await work()).toMatchObject({
      status: 'skipped',
      error: expect.stringContaining('does not need a restart') as string,
    });
    saw(machineId);
    await open();
    later(12 * 60 * minute);
    expect(await work()).toMatchObject({ status: 'skipped', error: expect.stringContaining('closed') as string });
    expect(wasSent()).toBe(false);
    expect(messages()).toEqual([]);
  });

  it('is not needed any more when the machine has started since the last full check', async () => {
    write('uptime', '60');
    later(5 * minute);
    await open();
    expect(await work()).toMatchObject({ status: 'skipped', error: expect.stringContaining('since') as string });
    expect(wasSent()).toBe(false);
  });

  it('waits for a full check, for packages that are being installed, and takes no place meanwhile', async () => {
    requestTask(database, { taskKey: 'full_check', machineId, actor });
    await open();
    expect(await work()).toMatchObject({ status: 'pending', error: expect.stringContaining('full check') as string });
    expect(claimJob(database, Object.keys(jobDefinitions))).toBeUndefined();
    database.delete(taskRequest).run();
    write('busy');
    later(31_000);
    expect(await work()).toMatchObject({ status: 'pending', error: expect.stringContaining('packages') as string });
    rmSync(join(fakes, 'busy'));
    later(31_000);
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(restartsTold()).toHaveLength(1);
  });

  it('does not come when the machine says at that moment that it opens SSH', async () => {
    await open();
    writeFileSync(join(fakes, 'opening'), 'opening=unknown UFW runs a script\n');
    expect(await work()).toMatchObject({
      status: 'skipped',
      error: expect.stringContaining('cannot tell whether that opens SSH: UFW runs a script') as string,
    });
    expect(wasSent()).toBe(false);
  });

  it('comes one after the other for machines with the same main role, each after a full check of the one before', async () => {
    const other = addManaged('cobalt');
    later(minute);
    await open();
    later(1000);
    await open(other);
    expect(await work()).toMatchObject({ status: 'succeeded' });
    rmSync(join(fakes, 'sent'));
    expect(await work()).toMatchObject({ status: 'pending', error: expect.stringContaining('atlas') as string });
    expect(wasSent()).toBe(false);
    database.delete(taskRequest).run();
    later(31_000);
    saw(machineId, false);
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(wasSent()).toBe(true);
  });

  it('waits for a restart of another with the same main role that the owner asked for', async () => {
    const other = addManaged('cobalt');
    expect(startRestart(database, other, { actor, settings })).toMatchObject({ ok: true });
    claimJob(database, ['restart_machine']);
    await open();
    expect(await work()).toMatchObject({ status: 'pending', error: expect.stringContaining('cobalt') as string });
  });

  it.each([
    ['away', 'not back', 'has not come back'],
    ['stuck', 'did not restart', 'did not restart'],
  ])(
    'tells the owner at once when the machine is %s after it, and stops the others',
    async (state, title, reason) => {
      const other = addManaged('cobalt');
      write(state);
      later(minute);
      await open();
      // The clock jumps with each look, instead of 15 minutes of waiting.
      let clock = Date.now();
      const jump = vi.spyOn(Date, 'now').mockImplementation(() => (clock += 5 * minute));
      const step = await work();
      jump.mockRestore();
      expect(step).toMatchObject({ status: 'failed', error: expect.stringContaining(reason) as string });
      expect(messages()).toEqual([
        expect.objectContaining({
          severity: 'critical',
          machineId,
          title: expect.stringContaining(title) as string,
          body: expect.stringContaining(reason) as string,
        }),
      ]);
      expectReadableEntries(database, [new RegExp(title)]);
      expect(restartsTold()).toHaveLength(1);
      later(20 * minute);
      await open(other);
      expect(await work()).toMatchObject({ status: 'pending', error: expect.stringContaining('atlas') as string });
    },
    30_000,
  );

  it('is not sent again after a stop of the worker', async () => {
    await open();
    const claimed = claimJob(database, ['restart_machine']);
    const { id } = claimed ?? { id: '' };
    const mark = { sentAt: Date.now(), boot: 'aaaa-0', running: ['service nginx.service'], isBack: false };
    database.transaction((transaction) => saveJobParameters(transaction, id, { restart: mark }));
    database.update(jobStep).set({ status: 'running' }).where(eq(jobStep.jobId, id)).run();
    endInterruptedJobs(database, () => {});
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(wasSent()).toBe(false);
    expect(restartsTold()).toHaveLength(1);
  });

  it('does not come when the owner has moved the window meanwhile', async () => {
    requestTask(database, { taskKey: 'full_check', machineId, actor: 'fleet' });
    await open();
    expect(await work()).toMatchObject({ status: 'pending' });
    database.delete(taskRequest).run();
    const closed = { cronExpression: '0 3 * * *', intervalSeconds: null, windowStart: 180, windowEnd: 300 };
    saveSchedule(database, { taskKey: 'restart_window', machineId, enabled: true, timing: closed }, actor);
    later(31_000);
    expect(await work()).toMatchObject({
      status: 'skipped',
      error: expect.stringContaining('window was changed') as string,
    });
    expect(wasSent()).toBe(false);
  });

  it('holds up nothing that the owner asks for while it waits', async () => {
    const other = addManaged('cobalt');
    requestTask(database, { taskKey: 'full_check', machineId, actor: 'fleet' });
    await open();
    expect(await work()).toMatchObject({ status: 'pending' });
    expect(startRestart(database, other, { actor, settings })).toMatchObject({ ok: true });
    expect(startRestart(database, machineId, { actor, settings })).toMatchObject({ ok: false });
    expect(await work()).toMatchObject({ status: 'succeeded' });
    saw(other, false);
    expect(startRestart(database, machineId, { actor, settings })).toMatchObject({ ok: true });
  });

  it('is told and checked when it is cancelled after it was sent', async () => {
    await open();
    const { id = '' } = database.select().from(job).get() ?? {};
    const mark = { sentAt: Date.now(), boot: 'aaaa-1', running: [], isBack: false };
    database.transaction((transaction) => saveJobParameters(transaction, id, { restart: mark }));
    expect(cancelJob(database, id, { actor, settings })).toEqual({ ok: true });
    expect(restartsTold()).toHaveLength(1);
    expect(database.select().from(taskRequest).all()).toMatchObject([{ taskKey: 'full_check', machineId }]);
  });

  it('is an ordinary restart when the owner runs its job again', async () => {
    await open();
    saw(machineId, false);
    await work();
    const { id: jobId = '' } = database.select().from(job).get() ?? {};
    const again = runJobAgain(database, { jobId, login: null, tryAnyway: false }, { actor, settings });
    expect(again).toMatchObject({ ok: true });
    expect(await work()).toMatchObject({ status: 'succeeded' });
    expect(wasSent()).toBe(true);
  });
});
