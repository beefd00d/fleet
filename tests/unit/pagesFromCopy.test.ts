import DatabaseDriver from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { openDatabaseOrCopy, type Database } from '../../src/server/database/connection';
import { job, jobStep } from '../../src/server/database/schema';
import { readPorkbunAccess } from '../../src/server/integrations/porkbunAccess';
import { readTailscaleAccess } from '../../src/server/integrations/tailscaleAccess';
import { listMachineJobs, readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { readSetupPlan } from '../../src/server/jobs/setupPlan';
import { readMachine } from '../../src/server/machines/readMachine';
import { databaseFileIn, parseWebSettings } from '../../src/server/settings';
import { readMachineAccess, saveAccess } from '../../src/server/ssh/access';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

it('shows jobs, integrations, disks and ways into a machine from a copy', async () => {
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
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  const settings = parseWebSettings(process.env);
  const readPages = (from: Database) => ({
    job: readJob(from, jobId, 'alex'),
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
  copy.$client.close();
});
