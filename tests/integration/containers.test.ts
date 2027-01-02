import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { openDatabase, type Database } from '../../src/server/database/connection';
import {
  fleetKey,
  job,
  jobStep,
  location,
  machine,
  role,
  scheduleRun,
  sftpEndpoint,
  sshAccess,
  taskRequest,
} from '../../src/server/database/schema';
import type { JobParameters } from '../../src/server/jobs/jobParameters';
import { emptySftpSnapshot, saveSftpSnapshot } from '../../src/server/sftp/sftpSnapshot';
import { saveWorkLimits } from '../../src/server/workLimits';
import { fingerprintOf } from '../../src/server/ssh/fingerprint';
import { webSettingsSchema, workerSettingsSchema } from '../../src/server/settings';
import {
  isDomainJob,
  fleetTaskKeys,
  isMachineTask,
  jobStepKeys,
  machineTaskKeys,
  taskDefinitions,
  workLimitBounds,
  type JobType,
} from '../../src/shared';
import { linkImageFiles, readContainerEnvironment, type Container } from '../containerEnvironment';
import { startFleet, startProcess } from '../startFleet';
import { addTailscaleReading } from '../testDatabase';

const readBuild = (directory: string) =>
  readdirSync(directory, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.js'))
    .map((file) => ({ file: join(directory, file), text: readFileSync(join(directory, file), 'utf8') }));
const countOf = (text: string, name: string) => [...text.matchAll(new RegExp(`\\b${name}\\b`, 'g'))].length;
const leaveOut = (names: string[], others: object) => names.filter((name) => !(name in others));

/** The settings of both processes are listed in every build, also those that nothing there reads. */
const withoutList = (text: string) => text.replace(/sharedSettings = \{[\s\S]*?parse(?:Worker|Web)Settings = /, '');
const listMentioned = (text: string, names: string[]) => names.filter((name) => countOf(withoutList(text), name) > 0);

/** What a build can start programs with. The bundler leaves one call behind whose result nothing uses. */
function listProgramStarters(text: string): string[] {
  const imported = /^import (.+) from ["'](?:node:)?child_process["'];$/gm;
  const code = text.replaceAll(imported, '').replaceAll(/^promisify\(execFile\);$/gm, '');
  return [...text.matchAll(imported)]
    .flatMap(([, names = '']) => names.match(/\w+/g) ?? [])
    .filter((name) => name !== 'as' && countOf(code, name) > 0);
}

/** esbuild and Vite leave out what nothing reaches, so what is in a build can run there. */
describe('the build of each process', () => {
  it('has nothing in the worker that reads a setting which only web has', () => {
    const [worker] = readBuild('dist/worker');
    if (!worker) throw new Error('There is no build of the worker');
    expect(worker.text).not.toContain('getWebSettings');
    expect(listProgramStarters(worker.text)).toContain('spawn');
    const onlyInWeb = leaveOut(Object.keys(webSettingsSchema.shape), workerSettingsSchema.shape);
    expect(onlyInWeb).toEqual(expect.arrayContaining(['FLEET_OWNER_LOGINS', 'FLEET_SEED_DIRECTORY']));
    expect(listMentioned(worker.text, onlyInWeb)).toEqual([]);
  });

  it('has nothing in web that reads a setting of the worker or starts a program', () => {
    const onlyInWorker = leaveOut(Object.keys(workerSettingsSchema.shape), webSettingsSchema.shape);
    expect(onlyInWorker).toContain('FLEET_BOOTSTRAP_DIRECTORY');
    const files = [...readBuild('dist/web'), ...readBuild('dist/server')];
    expect(files.some(({ text }) => text.includes('getWebSettings'))).toBe(true);
    const found = files.map(({ file, text }) => ({
      file,
      settings: listMentioned(text, onlyInWorker),
      programs: listProgramStarters(text),
    }));
    expect(found.filter(({ settings, programs }) => settings.length + programs.length > 0)).toEqual([]);
  });
});

const longestPass = 90_000;
/** A new machine can still be starting, so they ask again and again. Stopping the worker ends them. */
const patientJobs: readonly string[] = ['read_host_key', 'set_up_machine', 'set_up_proxmox_node'] satisfies JobType[];
const nowhere = 'http://127.0.0.1:1';

function makeDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-container-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

/** Where the process starts, so that a file which its image lacks is missing here too. */
function makeImageFolder(container: Container): string {
  const directory = makeDirectory();
  linkImageFiles(container, directory);
  return directory;
}

/** What no container sets. Folders for this test, and addresses that nobody listens on, so that nothing outside is asked. */
function makeTestVariables() {
  const directory = makeDirectory();
  const folders = { data: join(directory, 'data'), host: join(directory, 'host'), audit: join(directory, 'audit') };
  for (const folder of [folders.data, join(folders.host, 'request'), join(folders.host, 'status'), folders.audit]) {
    mkdirSync(folder, { recursive: true });
  }
  return {
    FLEET_DATA_DIRECTORY: folders.data,
    FLEET_HOST_DIRECTORY: folders.host,
    FLEET_AUDIT_DIRECTORY: folders.audit,
    FLEET_SOCKET_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: 'alex',
    FLEET_PORKBUN_ADDRESS: nowhere,
    FLEET_TAILSCALE_ADDRESS: nowhere,
    FLEET_DISCORD_ADDRESS: nowhere,
  };
}

const requestedTasks = [...fleetTaskKeys, ...machineTaskKeys].filter((key) => !taskDefinitions[key].isKeptByMachine);

/** One that a service has read. Fleet has a login as root there, and every connection is refused. */
function addMachine(database: Database, name: string) {
  const { id: roleId } = database.select().from(role).where(eq(role.code, 'app')).get() ?? {};
  const { id: locationId } = database.select().from(location).where(eq(location.code, 'nyc')).get() ?? {};
  const { id: machineId } = database
    .insert(machine)
    .values({ kind: 'vps', name, lifecycle: 'active', manageLevel: 'manage', primaryRoleId: roleId, locationId })
    .returning()
    .get();
  addTailscaleReading(database, machineId);
  const hostKey = 'ssh-ed25519 AAAAexample';
  const login = { host: '127.0.0.1', port: 1, username: 'root', hostKey };
  const { id: accessId } = database
    .insert(sshAccess)
    .values({ machineId, method: 'fleet_key', status: 'working', ...login })
    .returning()
    .get();
  return { machineId, accessId, fingerprint: fingerprintOf(hostKey) };
}

/** Storage whose login is refused a connection too. */
function addStorage(database: Database) {
  const { id: primaryRoleId } = database.select().from(role).where(eq(role.code, 'sto')).get() ?? {};
  const { id: locationId } = database.select().from(location).where(eq(location.code, 'nyc')).get() ?? {};
  const { id: machineId } = database
    .insert(machine)
    .values({ kind: 'sftp', name: 'vault', lifecycle: 'active', primaryRoleId, locationId })
    .returning()
    .get();
  const login = { host: '127.0.0.1', port: 1, username: 'backup', hostKey: 'ssh-ed25519 AAAAexample', basePath: '.' };
  database
    .insert(sftpEndpoint)
    .values({ machineId, authMethod: 'fleet_key', keyType: 'ed25519', status: 'working', ...login })
    .run();
  saveSftpSnapshot(database, machineId, emptySftpSnapshot());
  return machineId;
}

/** Asks for each scheduled task, and queues a job of each type. Each has a machine of its own, so that none waits for another. */
function fillQueue(database: Database) {
  const { machineId: watched } = addMachine(database, 'silver');
  const storageId = addStorage(database);
  const request = { requestedAt: new Date(), actor: 'owner@example.dev' };
  for (const taskKey of requestedTasks) {
    const isForStorage = taskDefinitions[taskKey].runsOn === 'sftp';
    const machineId = isMachineTask(taskKey) ? (isForStorage ? storageId : watched) : null;
    database
      .insert(taskRequest)
      .values({ taskKey, machineId, ...request })
      .run();
  }
  const waiting = { machineId: watched, name: 'silver', state: 'waiting' as const, jobId: null };
  const withoutMachine: Partial<Record<JobType, JobParameters>> = {
    check_service: {
      check: { domainId: watched, name: 'photos.example.com', machineId: watched, targets: [], current: [] },
    },
    update_machines: {
      updateRun: {
        scope: 'security',
        actor: request.actor,
        lookedAt: Date.now(),
        machines: [{ ...waiting, note: null, findings: [], since: null }],
      },
    },
  };
  for (const [index, type] of (Object.keys(jobStepKeys) as JobType[]).entries()) {
    const isWithoutMachine = isDomainJob(type) || type in withoutMachine;
    const own = isWithoutMachine ? null : addMachine(database, `machine-${index}`);
    const parameters = own ? { accessId: own.accessId, fingerprint: own.fingerprint } : (withoutMachine[type] ?? {});
    const { id: jobId } = database
      .insert(job)
      .values({ type, machineId: own?.machineId, parameters })
      .returning()
      .get();
    database
      .insert(jobStep)
      .values(jobStepKeys[type].map((key, order) => ({ jobId, key, order })))
      .run();
  }
}

const listWaiting = (database: Database) => [
  ...database
    .select()
    .from(taskRequest)
    .all()
    .map(({ taskKey }) => `task ${taskKey}`),
  ...database
    .select()
    .from(job)
    .all()
    .filter(
      ({ type, startedAt, status }) => startedAt === null || (status === 'running' && !patientJobs.includes(type)),
    )
    .map(({ type }) => `job ${type}`),
  ...database
    .select()
    .from(scheduleRun)
    .all()
    .filter(({ finishedAt }) => finishedAt === null)
    .map(({ taskKey }) => `run of ${taskKey}`),
];

describe('the worker with the variables of its container', () => {
  it('runs every scheduled task and takes every type of job without missing a setting', async () => {
    const variables = makeTestVariables();
    const { FLEET_PORT: _port, ...webImage } = readContainerEnvironment('web');
    const local = { FLEET_HOST: '127.0.0.1', FLEET_TRUSTED_PROXIES: '127.0.0.1' };
    const fleet = await startFleet({ ...webImage, ...variables, ...local }, makeImageFolder('web'));
    onTestFinished(async () => {
      await fleet.stop();
    });
    const database = openDatabase(join(variables.FLEET_DATA_DIRECTORY, 'fleet.sqlite'));
    onTestFinished(() => void database.$client.close());
    const { PATH: _imagePath, ...image } = readContainerEnvironment('worker');
    const worker = await startProcess(
      'dist/worker/main.js',
      { ...image, ...variables, FLEET_LOCATION_DATABASE_ADDRESS: nowhere },
      'The worker is ready',
      makeImageFolder('worker'),
    );
    onTestFinished(async () => {
      await worker.stop();
    });
    // Without them no login is tried.
    await vi.waitFor(() => expect(database.select().from(fleetKey).all()).toHaveLength(2), { timeout: 20_000 });
    saveWorkLimits(
      database,
      { jobsAtOnce: workLimitBounds.jobsAtOnce.highest, machinesAtOnce: 2 },
      'owner@example.dev',
    );
    fillQueue(database);
    try {
      await vi.waitFor(() => expect(listWaiting(database)).toEqual([]), { timeout: longestPass, interval: 500 });
    } catch (error) {
      console.log(worker.output());
      throw error;
    }
    expect(await worker.stop()).toBe(0);
    const said = [
      worker.output(),
      JSON.stringify(database.select().from(jobStep).all()),
      JSON.stringify(database.select().from(scheduleRun).all()),
    ].join('\n');
    expect(said).not.toMatch(/Settings are missing|FLEET_[A-Z_]+ is (?:not set|missing)|ENOENT/);
  }, 200_000);
});
