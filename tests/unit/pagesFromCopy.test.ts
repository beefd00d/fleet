import { readFileSync } from 'node:fs';
import DatabaseDriver from 'better-sqlite3';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openDatabaseOrCopy, type Database } from '../../src/server/database/connection';
import { job, jobStep } from '../../src/server/database/schema';
import { readDiagnostics } from '../../src/server/diagnostics/readDiagnostics';
import { readPollPoints } from '../../src/server/diagnostics/readPolls';
import { readWorkTimes } from '../../src/server/diagnostics/readWorkTimes';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { readPorkbunAccess, savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { readTailscaleAccess, saveTailscaleClient } from '../../src/server/integrations/tailscaleAccess';
import { listMachineJobs, readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { readSetupPlan } from '../../src/server/jobs/setupPlan';
import { readMachine } from '../../src/server/machines/readMachine';
import { describePollRun, savePollHours } from '../../src/server/schedules/pollHours';
import { databaseFileIn, parseWebSettings } from '../../src/server/settings';
import { readMachineAccess, saveAccess } from '../../src/server/ssh/access';
import { exampleKeys, startFakePorkbun } from '../fakePorkbun';
import { exampleClient, startFakeTailscale } from '../fakeTailscale';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

it('shows jobs, integrations, disks, ways into a machine and the times of polls from a copy', async () => {
  const directory = createTemporaryDirectory();
  const database = await createDatabase(directory);
  const { id: machineId } = prepareMachines(database).addMachine({ name: 'atlas' });
  const way = { machineId, host: '192.0.2.10', port: 22, username: 'root' };
  const { id: accessId } = saveAccess(database, way, { method: 'fleet_key', status: 'working', hostKey: null });
  const { id: jobId } = database
    .insert(job)
    .values({ type: 'read_host_key', machineId, parameters: { accessId }, status: 'running' })
    .returning()
    .get();
  database.insert(jobStep).values({ jobId, key: 'read_host_key', order: 0, output: 'one\n' }).run();
  vi.stubEnv('FLEET_DATA_DIRECTORY', directory);
  const porkbun = await startFakePorkbun();
  const tailscale = await startFakeTailscale();
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await Promise.all([porkbun.stop(), tailscale.stop()]);
  });
  const settings = parseWebSettings({
    ...process.env,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
  });
  const actor = 'owner@example.dev';
  expect(await savePorkbunKeys(database, settings, exampleKeys, actor)).toEqual({ ok: true });
  expect(await saveTailscaleClient(database, settings, exampleClient, actor)).toEqual({ ok: true });
  const audit: unknown = JSON.parse(readFileSync('tests/recorded/fleetAudit/disks-zfs-mirror.json', 'utf8'));
  expect(applyDetection(database, { machineId, audit })).toMatchObject({ ok: true });
  const now = Date.now();
  savePollHours(database, [
    describePollRun({ taskKey: 'pulse_read', startedAt: new Date(now), duration: 100, state: 'succeeded' }),
  ]);
  const week = { view: 'tasks', period: 'week', perMachine: false, machine: null, work: null } as const;
  const readPages = (from: Database) => ({
    diagnostics: readDiagnostics(from, week),
    workTimes: readWorkTimes(from, { period: 'week' }),
    polls: readPollPoints(from, { period: 'day', work: 'pulse_read' }, now),
    job: readJob(from, jobId, settings),
    log: readJobLog(from, jobId, null),
    jobs: listMachineJobs(from, machineId),
    machine: readMachine(from, machineId),
    access: readMachineAccess(from, machineId, settings),
    plan: readSetupPlan(from, machineId, settings),
    porkbun: readPorkbunAccess(from, settings),
    tailscale: readTailscaleAccess(from, settings),
  });
  // What the opening does without room for the index of the WAL.
  vi.spyOn(DatabaseDriver.prototype, 'pragma').mockImplementationOnce(() => {
    throw Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR_SHMSIZE' });
  });
  const { database: copy, isCopy } = openDatabaseOrCopy(databaseFileIn(directory));
  expect(isCopy).toBe(true);
  const pages = readPages(copy);
  expect(pages).toEqual(readPages(database));
  expect(pages).toMatchObject({ job: { state: 'running' }, machine: { name: 'atlas' }, jobs: [{ id: jobId }] });
  expect(pages.log.lines).toHaveLength(1);
  expect(pages.diagnostics).toMatchObject([{ work: 'pulse_read', runs: 1 }]);
  expect(pages.workTimes.totals).toHaveLength(1);
  expect(pages.polls.parts).toHaveLength(1);
  expect(pages.machine?.storage.disks?.length).toBeGreaterThan(0);
  expect(pages.porkbun.check?.problems).toEqual([]);
  expect(pages.tailscale.check?.problems).toEqual([]);
  copy.$client.close();
});
