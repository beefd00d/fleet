import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  incident,
  job,
  jobStep,
  machine,
  monitor,
  monitorState,
  role,
  scheduleRun,
  sshAccess,
  updateState,
} from '../../src/server/database/schema';
import { cancelJob, runJobAgain, startRestart, startUpdateRun } from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs } from '../../src/server/jobs/claimJob';
import { readJob } from '../../src/server/jobs/readJobs';
import { listBusyMachines } from '../../src/server/machines/checkedMachines';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { describePreview, planRun } from '../../src/server/updatesOfMachines/updateRun';
import type { WaitingPackage } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { addTailscaleReading, createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const minute = 60_000;

let database: Database;
let settings: WorkerSettings;
let machines: ReturnType<typeof prepareMachines>;
let clock: number;
beforeEach(async () => {
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  database = await createDatabase();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
  });
  machines = prepareMachines(database);
  clock = Date.now();
  vi.useFakeTimers({ toFake: ['Date'], now: clock });
  return () => vi.useRealTimers();
});

const pass = (milliseconds: number) => vi.setSystemTime((clock += milliseconds));

/** Each has a main role of its own, unless the test gives one. */
function addManaged(name: string, values: Partial<typeof machine.$inferInsert> = {}) {
  const own = database
    .insert(role)
    .values({ name, code: name.slice(0, 3), color: 'blue' })
    .returning()
    .get();
  const { id: machineId } = machines.addMachine({
    name,
    lifecycle: 'active',
    manageLevel: 'manage',
    primaryRoleId: own.id,
    ...values,
  });
  const wayIn = { host: '100.64.0.9', port: 5822, username: 'alex', hostKey: 'ssh-ed25519 AAAAexample' };
  database
    .insert(sshAccess)
    .values({ machineId, method: 'fleet_key', status: 'working', ...wayIn })
    .run();
  addTailscaleReading(database, machineId);
  return machineId;
}

const start = (machineIds: string[], order = machineIds) =>
  startUpdateRun(database, { machineIds, scope: 'security' }, { actor, settings, order });
function started(machineIds: string[], order = machineIds) {
  const result = start(machineIds, order);
  if (!result.ok) throw new Error(result.problem);
  return result.jobId;
}

/** One look of the run, as the worker would do it once the pause is over. */
async function look() {
  pass(6000);
  const claimed = claimJob(database, ['update_machines']);
  if (!claimed) throw new Error('The run does not look again');
  const { signal: stopping } = new AbortController();
  await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping });
}
const runOf = (jobId: string) => readJob(database, jobId, settings)?.updateRun;
const statesOf = (jobId: string) => runOf(jobId)?.machines.map(({ name, state }) => `${name} ${state}`);
const childOf = (machineId: string) =>
  database
    .select()
    .from(job)
    .where(and(eq(job.machineId, machineId), eq(job.type, 'install_updates')))
    .get();

function endChild(machineId: string, status: 'succeeded' | 'failed' = 'succeeded', error: string | null = null) {
  const child = childOf(machineId);
  if (!child) throw new Error('Nothing was started on the machine');
  database.update(job).set({ status, finishedAt: new Date() }).where(eq(job.id, child.id)).run();
  database.update(jobStep).set({ status, error, finishedAt: new Date() }).where(eq(jobStep.jobId, child.id)).run();
}
function addFullCheck(machineId: string, result: 'succeeded' | 'failed' = 'succeeded') {
  const at = new Date(clock + 1000);
  database
    .insert(scheduleRun)
    .values({ taskKey: 'full_check', machineId, dueAt: at, startedAt: at, finishedAt: at, result })
    .run();
}
const addFinding = (machineId: string, id: string) =>
  database
    .insert(checkResult)
    .values({
      machineId,
      checkKey: 'firewall_on',
      status: 'changed',
      severity: 'critical',
      firstSeenAt: new Date(),
      checkedAt: new Date(),
      differences: [
        { id, severity: 'critical', expected: 'on', actual: 'off', firstSeenAt: new Date().toISOString(), meaning: '' },
      ],
    })
    .run();

describe('updates on several machines', () => {
  it('come one after the other, the most urgent first, and watch the first for 10 minutes', async () => {
    const [atlas, cobalt, dune] = [addManaged('atlas'), addManaged('cobalt'), addManaged('dune')];
    const jobId = started([atlas, cobalt, dune], [dune, atlas, cobalt]);
    expect(statesOf(jobId)).toEqual(['dune waiting', 'atlas waiting', 'cobalt waiting']);
    await look();
    expect(statesOf(jobId)).toEqual(['dune installing', 'atlas waiting', 'cobalt waiting']);
    await look();
    expect(childOf(atlas)).toBeUndefined();

    endChild(dune);
    await look();
    addFullCheck(dune);
    await look();
    expect(runOf(jobId)?.machines[0]).toMatchObject({
      state: 'checking',
      note: expect.stringContaining('10 minutes') as string,
    });
    pass(10 * minute);
    await look();
    expect(statesOf(jobId)?.[0]).toBe('dune done');
    expect(childOf(atlas)).toBeUndefined();

    for (const machineId of [atlas, cobalt]) {
      await look();
      endChild(machineId);
      await look();
      // Without a full check of now it does not count as good.
      await look();
      expect(statesOf(jobId)).toContain(`${machineId === atlas ? 'atlas' : 'cobalt'} checking`);
      addFullCheck(machineId);
      await look();
    }
    expect(statesOf(jobId)).toEqual(['dune done', 'atlas done', 'cobalt done']);
    expect(readJob(database, jobId, settings)).toMatchObject({ state: 'succeeded', canRunAgain: false });
    expect(database.select().from(job).where(eq(job.type, 'restart_machine')).all()).toEqual([]);
  });

  it('stop at the first that fails, say which were done, failed and not started, and go on with the rest when asked', async () => {
    const [atlas, cobalt, dune] = [addManaged('atlas'), addManaged('cobalt'), addManaged('dune')];
    const jobId = started([atlas, cobalt, dune]);
    await look();
    endChild(atlas);
    await look();
    addFullCheck(atlas);
    pass(10 * minute);
    await look();
    await look();
    endChild(cobalt, 'failed', 'Another program installed packages for longer than 10 minutes');
    await look();
    expect(statesOf(jobId)).toEqual(['atlas done', 'cobalt failed', 'dune not_started']);
    expect(runOf(jobId)?.machines[1]?.note).toContain('Another program');
    const page = readJob(database, jobId, settings);
    expect(page).toMatchObject({ state: 'failed', canRunAgain: true });
    expect(page?.steps[0]?.note).toContain('did not start the other 1');
    expect(childOf(dune)).toBeUndefined();
    expect(listMachineUpdates(database, settings).run?.jobId).toBe(jobId);

    const again = runJobAgain(database, { jobId, login: null, tryAnyway: false }, { actor, settings });
    expect(again).toEqual({ ok: true, jobId });
    expect(statesOf(jobId)).toEqual(['atlas done', 'cobalt waiting', 'dune waiting']);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas done', 'cobalt installing', 'dune waiting']);
  });

  it.each([
    ['a check finds something new', (id: string) => void addFinding(id, 'new'), 'found a new problem: '],
    ['the full check fails', (id: string) => addFullCheck(id, 'failed'), 'The full check after the updates failed'],
    ['no full check comes', () => pass(21 * minute), 'There was no full check'],
  ])('stop when %s after the updates', async (_, happen, reason) => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const jobId = started([atlas, cobalt]);
    await look();
    endChild(atlas);
    await look();
    happen(atlas);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas failed', 'cobalt not_started']);
    expect(runOf(jobId)?.machines[0]?.note).toContain(reason);
  });

  it('take no notice of a finding that was open before', async () => {
    const atlas = addManaged('atlas');
    addFinding(atlas, 'old');
    const jobId = started([atlas]);
    await look();
    endChild(atlas);
    await look();
    addFullCheck(atlas);
    pass(10 * minute);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas done']);
  });

  it('wait for the monitors of a machine, and stop when one that was up stays down', async () => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const addDown = (name: string) => {
      const { id: monitorId } = database
        .insert(monitor)
        .values({ name, machineId: atlas, type: 'ping', target: '192.0.2.10', reach: 'internet' })
        .returning()
        .get();
      database
        .insert(incident)
        .values({ monitorId, addressFamily: 'ipv4', startedAt: new Date(), locationsFailing: [] })
        .run();
    };
    addDown('Broken before');
    const jobId = started([atlas, cobalt]);
    await look();
    endChild(atlas);
    await look();
    addDown('Shop');
    addFullCheck(atlas);
    await look();
    expect(runOf(jobId)?.machines[0]?.note).toBe('Installed. Waiting until these monitors are up again: Shop');
    pass(5 * minute);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas failed', 'cobalt not_started']);
    expect(runOf(jobId)?.machines[0]?.note).toContain('These monitors are down after the updates: Shop');
  });

  it('go on only after the monitors of a machine were checked', async () => {
    const atlas = addManaged('atlas');
    const { id: monitorId } = database
      .insert(monitor)
      .values({ name: 'Shop', machineId: atlas, type: 'ping', target: '192.0.2.10', reach: 'internet' })
      .returning()
      .get();
    const state = { monitorId, addressFamily: 'ipv4', state: 'up', failuresInARow: 0 } as const;
    database
      .insert(monitorState)
      .values({ ...state, locationsFailing: [], stateSince: new Date(clock), checkedAt: new Date(clock) })
      .run();
    addMissingSchedules(database);
    const jobId = started([atlas]);
    await look();
    endChild(atlas);
    await look();
    addFullCheck(atlas);
    pass(3 * minute);
    await look();
    expect(runOf(jobId)?.machines[0]?.note).toBe('Installed. Waiting until these monitors were checked: Shop');
    database
      .update(monitorState)
      .set({ checkedAt: new Date(clock), failuresInARow: 1 })
      .run();
    await look();
    expect(runOf(jobId)?.machines[0]?.note).toContain('were checked: Shop');
    database.update(monitorState).set({ failuresInARow: 0 }).run();
    pass(10 * minute);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas done']);
  });

  it('wait for another job of the machine, and for a restart of one with the same main role, but not for ever', async () => {
    const { id: primaryRoleId } = machines.applications;
    const [atlas, cobalt] = [addManaged('atlas', { primaryRoleId }), addManaged('cobalt', { primaryRoleId })];
    expect(startRestart(database, cobalt, { actor, settings })).toMatchObject({ ok: true });
    claimJob(database, ['restart_machine']);
    const jobId = started([atlas]);
    await look();
    expect(runOf(jobId)?.machines[0]).toMatchObject({
      state: 'waiting',
      note: expect.stringContaining('cobalt') as string,
    });
    expect(childOf(atlas)).toBeUndefined();
    for (let passed = 0; passed < 3; passed += 1) {
      pass(21 * minute);
      await look();
    }
    expect(statesOf(jobId)).toEqual(['atlas failed']);
    expect(runOf(jobId)?.machines[0]?.note).toContain('Nothing was installed');
  });

  it('do not touch a machine while one with the same main role is not back from a restart', async () => {
    const { id: primaryRoleId } = machines.applications;
    const [atlas, cobalt] = [addManaged('atlas', { primaryRoleId }), addManaged('cobalt', { primaryRoleId })];
    expect(startRestart(database, cobalt, { actor, settings })).toMatchObject({ ok: true });
    claimJob(database, ['restart_machine']);
    database.update(job).set({ status: 'failed', finishedAt: new Date() }).run();
    const jobId = started([atlas]);
    await look();
    expect(runOf(jobId)?.machines[0]?.note).toContain('Waiting for a full check of cobalt');
    expect(childOf(atlas)).toBeUndefined();
  });

  it('go on after a stop of the worker, and start nothing when Fleet was off for long', async () => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const jobId = started([atlas, cobalt]);
    await look();
    // The worker stops in the middle of a look.
    pass(6000);
    claimJob(database, ['update_machines']);
    database.update(jobStep).set({ status: 'running' }).where(eq(jobStep.jobId, jobId)).run();
    endInterruptedJobs(database, () => {});
    expect(readJob(database, jobId, settings)?.isActive).toBe(true);
    await look();
    expect(statesOf(jobId)).toEqual(['atlas installing', 'cobalt waiting']);

    // Waiting for a place is no stop.
    pass(61 * minute);
    await look();
    expect(readJob(database, jobId, settings)?.isActive).toBe(true);

    pass(61 * minute);
    endInterruptedJobs(database, (transaction, ended) => {
      if (ended.type === 'update_machines') jobDefinitions.update_machines.end?.(transaction, ended);
    });
    expect(readJob(database, jobId, settings)?.isActive).toBe(false);
    expect(childOf(atlas)?.status).toBe('cancelled');
    expect(statesOf(jobId)).toEqual(['atlas not_started', 'cobalt not_started']);
  });

  it('also take back an installation that has not begun when they are cancelled', async () => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const jobId = started([atlas, cobalt]);
    await look();
    expect(childOf(atlas)?.status).toBe('queued');
    expect(cancelJob(database, jobId, { actor, settings })).toEqual({ ok: true });
    expect(childOf(atlas)?.status).toBe('cancelled');
    expect(statesOf(jobId)).toEqual(['atlas not_started', 'cobalt not_started']);
  });

  it('do not go on when the worker stopped after a failure was saved', async () => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const jobId = started([atlas, cobalt]);
    const run = runOf(jobId);
    if (!run) throw new Error('No run');
    const parameters = database.select().from(job).where(eq(job.id, jobId)).get()?.parameters;
    const updateRun = parameters?.updateRun as { machines: Record<string, string>[] };
    database
      .update(job)
      .set({
        parameters: {
          ...parameters,
          updateRun: {
            ...updateRun,
            machines: updateRun.machines.map((entry, index) =>
              index === 0 ? { ...entry, state: 'failed', note: 'No space' } : entry,
            ),
          },
        },
      })
      .where(eq(job.id, jobId))
      .run();
    await look();
    expect(statesOf(jobId)).toEqual(['atlas failed', 'cobalt not_started']);
    expect(readJob(database, jobId, settings)?.steps[0]?.note).toContain('No space');
    expect(childOf(cobalt)).toBeUndefined();
  });

  it('start no other machine once they are cancelled', async () => {
    const [atlas, cobalt] = [addManaged('atlas'), addManaged('cobalt')];
    const jobId = started([atlas, cobalt]);
    await look();
    pass(6000);
    const claimed = claimJob(database, ['update_machines']);
    if (!claimed) throw new Error('The run does not look again');
    endChild(atlas);
    expect(cancelJob(database, jobId, { actor, settings })).toEqual({ ok: true });
    await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping: new AbortController().signal });
    expect(statesOf(jobId)).toEqual(['atlas cut_off', 'cobalt not_started']);
    expect(claimJob(database, ['update_machines'])).toBeUndefined();
  });

  it('are refused as a whole for a machine that Fleet must not change', () => {
    const good = addManaged('atlas');
    const nodeRole = database.select().from(role).where(eq(role.code, 'pve')).get()?.id ?? '';
    const refused = {
      central: addManaged('central', { isCentral: true }),
      node: addManaged('node', { kind: 'dedicated', primaryRoleId: nodeRole }),
      storage: addManaged('storage', { kind: 'dedicated', primaryRoleId: machines.trueNas.id }),
      watched: addManaged('watched', { manageLevel: 'monitor' }),
      router: addManaged('router', { kind: 'network_device' }),
      gone: '00000000-0000-4000-8000-000000000000',
    };
    for (const machineId of Object.values(refused)) expect(start([good, machineId])).toMatchObject({ ok: false });
    expect(database.select().from(job).all()).toEqual([]);
    expect(start([good])).toMatchObject({ ok: true });
    expect(start([good])).toMatchObject({ ok: false, problem: expect.stringContaining('already') as string });
  });

  it('show the packages of each machine and what they interrupt first', () => {
    const atlas = addManaged('atlas');
    const waiting = (name: string, isSecurity: boolean): WaitingPackage => ({
      name,
      isSecurity,
      installed: '1',
      available: '2',
      firstSeenAt: new Date().toISOString(),
    });
    const packages = [waiting('openssl', true), waiting('docker.io', true), waiting('tzdata', false)];
    database.insert(updateState).values({ machineId: atlas, packages, checkedAt: new Date() }).run();
    const preview = (scope: 'security' | 'all') => {
      const plan = planRun(database, { machineIds: [atlas, atlas], scope }, { order: [atlas], actor });
      return describePreview(database, plan, settings);
    };
    expect(preview('security')).toMatchObject({
      problem: null,
      machines: [{ name: 'atlas', packages: ['openssl'], leftOut: ['docker.io'] }],
    });
    expect(preview('all').machines).toHaveLength(1);
    expect(preview('all').machines[0]?.packages).toEqual(['openssl', 'docker.io', 'tzdata']);
    expect(preview('all').machines[0]?.interruptions.join()).toMatch(/Docker|container/);
  });
});

describe('a job at a home', () => {
  it('never runs beside one on the gateway there', () => {
    const home = { hosting: 'home' } as const;
    const gateway = addManaged('gateway', { ...home, isHomeGateway: true });
    const [atlas, cobalt, vps] = [addManaged('atlas', home), addManaged('cobalt', home), addManaged('dune')];
    const types = Object.keys(jobDefinitions);
    const claimed = () => claimJob(database, types)?.machineId;
    const restart = (machineId: string) => {
      pass(1000);
      expect(startRestart(database, machineId, { actor, settings })).toMatchObject({ ok: true });
    };
    [gateway, atlas, vps].forEach(restart);
    expect(claimed()).toBe(gateway);
    // Their checks would go through the gateway too.
    expect(listBusyMachines(database)).toEqual(new Set([gateway, atlas, cobalt]));
    expect(claimed()).toBe(vps);
    expect(claimed()).toBeUndefined();
    const end = (machineId: string) =>
      database.update(job).set({ status: 'succeeded' }).where(eq(job.machineId, machineId)).run();
    end(gateway);
    expect(claimed()).toBe(atlas);
    [gateway, cobalt].forEach(restart);
    // Beside each other the machines behind it may work.
    expect(claimed()).toBe(cobalt);
    end(atlas);
    expect(claimed()).toBeUndefined();
    end(cobalt);
    expect(claimed()).toBe(gateway);
  });
});
