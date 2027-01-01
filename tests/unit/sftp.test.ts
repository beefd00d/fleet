import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkNow, readMachineChecks } from '../../src/server/checks/readChecks';
import type { Database } from '../../src/server/database/connection';
import {
  event,
  job,
  jobStep,
  machine,
  notification,
  sftpEndpoint,
  taskRequest,
} from '../../src/server/database/schema';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readMonitoring } from '../../src/server/machines/monitoring';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { describeSftp } from '../../src/server/sftp/describeSftp';
import {
  confirmSftpHostKey,
  removeSftpAccess,
  saveSftpAccess,
  saveSftpCapacity,
  startSftpHostKeyReading,
  startSftpTest,
  unwatchFolder,
  watchFolder,
} from '../../src/server/sftp/sftpStorage';
import { fingerprintOf } from '../../src/server/ssh/fingerprint';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import {
  saveSftpAccessSchema,
  toRfc4716,
  watchFolderSchema,
  type CheckKey,
  type SftpAccessInput,
} from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { checkSftpFolders } from '../../src/worker/sftp/checkSftpFolders';
import { checkSftpLogin } from '../../src/worker/sftp/checkSftpLogin';
import { checkSftpSpace } from '../../src/worker/sftp/checkSftpSpace';
import { sftpRequests } from '../../src/worker/sftp/sftpClient';
import { withSftp } from '../../src/worker/sftp/sftpSession';
import type { PortAnswer } from '../../src/worker/ssh';
import { createFakeSftp, spaceExtension } from '../fakeSftp';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const ports = vi.hoisted(() => ({ probe: vi.fn<(host: string, port: number) => Promise<PortAnswer>>() }));
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => ({
  ...(await importOriginal()),
  probePort: ports.probe,
}));

const actor = 'owner@example.dev';
const password = 'correct horse $(id) battery';
const keyOf = (letter: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`;
const { signal } = new AbortController();
const now = () => Math.floor(Date.now() / 1000);
const hour = 3600;
const day = 24 * hour;
const loggedIn = 'Authenticated to 192.0.2.9 ([192.0.2.9]:22) using "password".';

let database: Database;
let settings: WorkerSettings;
let machineId: string;
let machines: ReturnType<typeof prepareMachines>;
let fakes: string;
let storage: ReturnType<typeof createFakeSftp>;

beforeEach(async () => {
  ports.probe.mockReset().mockResolvedValue('open');
  fakes = createTemporaryDirectory();
  storage = createFakeSftp(fakes);
  storage.set({ folders: { '.': [{ name: 'backups', type: 'folder' }] } });
  showKey('A');
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  // Another run of these tests on the same machine has its folders in the usual place.
  vi.stubEnv('TMPDIR', createTemporaryDirectory());
  onTestFinished(() => void vi.unstubAllEnvs());
  const directory = createTemporaryDirectory();
  settings = parseWorkerSettings({ FLEET_DATA_DIRECTORY: directory, FLEET_SECRET_KEY: 'a1'.repeat(32) });
  mkdirSync(join(directory, 'keys'), { mode: 0o700 });
  database = await createDatabase();
  addMissingSchedules(database);
  await makeMissingFleetKeys(database, settings);
  machines = prepareMachines(database);
  machineId = machines.addMachine({ name: 'vault', kind: 'sftp', lifecycle: 'active', manageLevel: 'record' }).id;
});

const showKey = (letter: string) =>
  writeFileSync(join(fakes, 'ssh-keyscan'), `#!/bin/sh\necho "192.0.2.9 ${keyOf(letter)}"\n`, { mode: 0o700 });
const login = (values: Partial<SftpAccessInput> = {}): SftpAccessInput => ({
  machineId,
  host: '192.0.2.9',
  port: 22,
  username: 'backup',
  basePath: '.',
  authMethod: 'password',
  keyType: null,
  password,
  ...values,
});
const save = (values: Partial<SftpAccessInput> = {}) => saveSftpAccess(database, settings, login(values), actor);
const confirm = (letter = 'A') =>
  confirmSftpHostKey(database, { machineId, fingerprint: fingerprintOf(keyOf(letter)) }, actor);
const work = async () => {
  const next = claimJob(database, Object.keys(jobDefinitions));
  if (!next) throw new Error('No job waits');
  await runJob(next, { database, settings, definitions: jobDefinitions, stopping: signal });
  return database.select().from(job).where(eq(job.id, next.id)).get()?.status;
};
/** Enters the login, confirms the fingerprint and tests it, as the owner does. */
const connect = async (values: Partial<SftpAccessInput> = {}) => {
  expect(save(values)).toMatchObject({ ok: true });
  expect(await work()).toBe('succeeded');
  expect(confirm()).toMatchObject({ ok: true });
  return work();
};
const reading = () => ({ database, settings, signal, machineId });
const endpoint = () => database.select().from(sftpEndpoint).where(eq(sftpEndpoint.machineId, machineId)).get();
const page = () => describeSftp(database, settings, machineId)?.storage;
const checkOf = (key: CheckKey) => readMachineChecks(database, machineId).checks.find((check) => check.key === key);
const findings = (key: CheckKey) => checkOf(key)?.differences.map(({ actual }) => actual);
const everythingStored = () =>
  JSON.stringify(
    [job, jobStep, event, notification, sftpEndpoint].map((table) => database.select().from(table).all()),
  ) + JSON.stringify(database.$client.prepare('select * from snapshot').all());
const openDirectories = () => readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-sftp-'));

describe('entering a login', () => {
  it('logs in only after the owner confirmed the fingerprint', async () => {
    expect(save()).toMatchObject({ ok: true });
    await work();
    expect(storage.logins()).toEqual([]);
    expect(page()).toMatchObject({ shownFingerprint: fingerprintOf(keyOf('A')), fingerprint: null });
    expect(startSftpTest(database, machineId)).toMatchObject({ ok: false });
    expect(confirm('B')).toMatchObject({ ok: false });
    expect(confirm()).toMatchObject({ ok: true });
    expect(await work()).toBe('succeeded');
    expect(endpoint()).toMatchObject({ status: 'working', hostKey: keyOf('A') });
    expect(storage.knownHosts()).toEqual([`fleet-${machineId} ${keyOf('A')}`]);
    expect(page()).toMatchObject({ problem: null, foundFolders: ['backups'] });
  });

  it('hands the password over on its own descriptor, and stores it nowhere in the clear', async () => {
    await connect();
    expect(storage.passwords()).toEqual([password]);
    expect(JSON.stringify(storage.logins())).not.toContain('horse');
    expect(everythingStored()).not.toContain('horse');
    expect(JSON.stringify(describeSftp(database, settings, machineId))).not.toContain('horse');
    const file = join(settings.FLEET_DATA_DIRECTORY, 'integrations', `sftp-${machineId}`);
    expect(readFileSync(file).includes('horse')).toBe(false);
    expect(openDirectories()).toEqual([]);
  });

  it('offers only the chosen key, and no password', async () => {
    await connect({ authMethod: 'fleet_key', keyType: 'rsa4096', password: null });
    expect(storage.passwords()).toEqual([]);
    const [parameters = []] = storage.logins();
    expect(parameters.filter((one) => one.startsWith('IdentityFile='))).toHaveLength(1);
    expect(parameters).toEqual(
      expect.arrayContaining([
        'StrictHostKeyChecking=yes',
        'PreferredAuthentications=publickey',
        'IdentityAgent=none',
        'BatchMode=yes',
      ]),
    );
  });

  it.each([{ host: '192.0.2.10' }, { port: 23 }, { username: 'other' }])(
    'wants the password again for another place or user: %o',
    async (values) => {
      await connect();
      expect(save({ ...values, password: null })).toMatchObject({
        ok: false,
        problem: expect.stringContaining('Enter the password') as string,
      });
      expect(save({ password: null, basePath: 'backups' })).toMatchObject({ ok: true });
    },
  );

  it('asks for the fingerprint again on another host', async () => {
    await connect();
    expect(save({ host: '192.0.2.10' })).toMatchObject({ ok: true });
    expect(endpoint()).toMatchObject({ hostKey: null, status: 'untested' });
    expect(await checkSftpLogin(reading())).toMatchObject({ skipped: expect.any(String) as string });
  });

  it('refuses every machine that is no SFTP storage in use', () => {
    const others = [
      machines.addMachine({ name: 'atlas', lifecycle: 'active' }),
      machines.addMachine({ name: 'basalt', primaryRoleId: machines.trueNas.id, lifecycle: 'active' }),
      machines.addMachine({ name: 'attic', kind: 'sftp', lifecycle: 'retired' }),
    ];
    for (const { id } of others) {
      expect(saveSftpAccess(database, settings, login({ machineId: id }), actor)).toMatchObject({ ok: false });
      expect(startSftpTest(database, id)).toMatchObject({ ok: false });
      expect(startSftpHostKeyReading(database, id)).toMatchObject({ ok: false });
      expect(describeSftp(database, settings, id)).toBeNull();
    }
    expect(database.select().from(job).all()).toEqual([]);
  });

  it.each([
    { host: '-oProxyCommand=id' },
    { host: 'a b' },
    { host: 'storage.example.dev\nx' },
    { host: 'user@storage.example.dev' },
    { username: '-l root' },
    { username: 'a\nb' },
    { port: 0 },
    { port: 65_536 },
    { basePath: 'a\nb' },
    { basePath: '' },
    { password: 'a\nb' },
    { password: '' },
    { authMethod: 'fleet_key' as const },
    { keyType: 'ed25519' as const },
  ])('refuses %o', (values) => {
    expect(saveSftpAccessSchema.safeParse(login(values)).success).toBe(false);
  });

  it('removes everything, and touches no other machine', async () => {
    await connect();
    expect(database.select().from(taskRequest).all()).not.toEqual([]);
    watchFolder(database, { machineId, path: 'backups', label: '', expectedEverySeconds: day }, actor);
    expect(removeSftpAccess(database, settings, machineId, actor)).toEqual({ ok: true });
    expect(endpoint()).toBeUndefined();
    expect(database.select().from(taskRequest).all()).toEqual([]);
    expect(existsSync(join(settings.FLEET_DATA_DIRECTORY, 'integrations', `sftp-${machineId}`))).toBe(false);
    expect(readMachineChecks(database, machineId)).toMatchObject({ isChecked: false, checks: [] });
    expect(database.select().from(machine).where(eq(machine.id, machineId)).get()).toBeDefined();
  });
});

describe('a login that does not work', () => {
  const refused = ['debug1: Next authentication method: password', 'Permission denied, please try again.'];

  it('is tried once, and then only when the owner asks', async () => {
    await connect();
    storage.set({ folders: {}, messages: refused, endsWith: 5 });
    await checkSftpLogin(reading());
    const logins = storage.logins().length;
    expect(endpoint()?.status).toBe('refused');
    expect(findings('sftp_login')).toEqual(['The storage refused the login']);
    expect(checkOf('sftp_login')).toMatchObject({
      severity: 'critical',
      title: 'Fleet cannot use the storage',
    });
    expect(database.select().from(notification).all()[0]?.body).toContain(
      'Fleet cannot use the storage: The storage refused',
    );
    expect(database.select().from(notification).all().length).toBeGreaterThan(0);
    for (const task of [checkSftpLogin, checkSftpFolders, checkSftpSpace]) {
      expect(await task(reading())).toMatchObject({ skipped: expect.stringContaining('Test again') as string });
    }
    expect(checkNow(database, { machineId, actor, auditDirectory: undefined })).toMatchObject({ ok: false });
    expect(storage.logins()).toHaveLength(logins);

    expect(startSftpTest(database, machineId)).toMatchObject({ ok: true });
    expect(await work()).toBe('failed');
    expect(storage.logins()).toHaveLength(logins + 1);
    storage.set({ folders: { '.': [] } });
    startSftpTest(database, machineId);
    expect(await work()).toBe('succeeded');
    expect(findings('sftp_login')).toEqual([]);
    expect(endpoint()?.status).toBe('working');
  });

  it('counts as refused when the server hangs up in the middle of it', async () => {
    await connect();
    const messages = ['debug1: Next authentication method: password', 'Connection closed by 192.0.2.9 port 22'];
    storage.set({ folders: {}, messages, endsWith: 255 });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe('refused');
  });

  const tried = 'debug1: Next authentication method: password';
  it.each([
    ['ends without a word after it got the password', [tried], undefined],
    [
      'offers no login with a password',
      ['debug1: No more authentication methods to try.', 'backup@192.0.2.9: Permission denied (publickey).'],
      undefined,
    ],
    ['claims in its greeting that the login worked', [tried, 'Connection closed by 192.0.2.9 port 22'], loggedIn],
    ['claims in its greeting to have another fingerprint', [...refused], 'Host key verification failed.'],
    ['claims both in a debug message', [tried, 'debug1: Remote: x', 'Host key verification failed.'], loggedIn],
  ])('counts as refused when the server %s', async (_what, messages, greeting) => {
    await connect();
    storage.set({ folders: {}, messages, endsWith: 255, ...(greeting && { greeting }) });
    await checkSftpLogin(reading());
    const logins = storage.logins().length;
    expect(endpoint()?.status).toBe('refused');
    expect(findings('sftp_host_key')).toEqual([]);
    await checkSftpLogin(reading());
    expect(storage.logins()).toHaveLength(logins);
  });

  it.each([
    ['before the login was accepted', [tried], 'refused'],
    ['after the login', [tried, loggedIn], 'unreachable'],
    ['before the login was tried', [], 'unreachable'],
  ])('tells a server that falls silent %s', async (_when, messages, kind) => {
    storage.set({ folders: {}, messages, hangs: true });
    const place = { machineId, host: '192.0.2.9', port: 22, username: 'backup', hostKey: keyOf('A') };
    const session = withSftp({ ...place, proof: { password } }, { signal, limitMilliseconds: 1000 }, () =>
      Promise.resolve('listed'),
    );
    await expect(session).rejects.toMatchObject({ kind });
    expect(openDirectories()).toEqual([]);
  });

  it.each([
    ['refused', refused],
    ['host_key_changed', ['Host key verification failed.']],
  ])('is no longer %s when a test got in and was cut off later', async (status, messages) => {
    await connect();
    storage.set({ folders: {}, messages, endsWith: 255 });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe(status);
    storage.set({ folders: { '.': [] }, messages: [tried, loggedIn], hangsUp: true });
    startSftpTest(database, machineId);
    expect(await work()).toBe('failed');
    expect(endpoint()?.status).toBe('unreachable');
    expect([findings('sftp_login'), findings('sftp_host_key')]).toEqual([[], []]);
  });

  it('is not taken for refused because of words of the server', async () => {
    await connect();
    const greeting =
      'Host key verification failed.\nbackup@192.0.2.9: Permission denied (password).\nPassword has expired';
    storage.set({ folders: {}, messages: [tried, loggedIn, 'Permission denied, please try again.'], greeting });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe('working');
    expect(page()?.problem).toMatchObject({ kind: 'folder' });
  });

  it('is not taken for refused when no login was tried', async () => {
    await connect();
    const messages = ['Connection closed by 192.0.2.9 port 22'];
    storage.set({ folders: {}, messages, greeting: 'Permission denied', endsWith: 255 });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe('unreachable');
  });

  it.each(['log', 'greeting'] as const)(
    'ends soon when the server floods the %s',
    async (flood) => {
      await connect();
      const startedAt = Date.now();
      storage.set({ folders: {}, hangs: true, flood });
      await checkSftpLogin(reading());
      expect(Date.now() - startedAt).toBeLessThan(10_000);
      expect(endpoint()?.status).toBe('working');
      expect(page()?.problem).toMatchObject({ kind: 'folder' });
      storage.set({ folders: {}, messages: [], hangs: true, flood });
      await checkSftpLogin(reading());
      expect(endpoint()?.status).toBe('refused');
      expect(openDirectories()).toEqual([]);
    },
    30_000,
  );

  it.each(['refused', 'host_key_changed'] as const)(
    'stays %s when a look that began before it ends well',
    async (status) => {
      await connect();
      watchFolder(database, { machineId, path: 'backups', label: '', expectedEverySeconds: day }, actor);
      storage.set({ folders: { backups: [{ name: 'a', time: now() }] } });
      const running = checkSftpFolders(reading());
      // As the job of "Test again" saves it, while the folders are still looked through.
      database.update(sftpEndpoint).set({ status }).run();
      expect(await running).toMatchObject({ skipped: expect.stringContaining('refused') as string });
      expect(endpoint()?.status).toBe(status);
      const logins = storage.logins().length;
      expect(await checkSftpLogin(reading())).toMatchObject({ skipped: expect.any(String) as string });
      expect(storage.logins()).toHaveLength(logins);
    },
  );

  it('stays refused when a test gets no answer', async () => {
    await connect();
    storage.set({ folders: {}, messages: refused, endsWith: 5 });
    await checkSftpLogin(reading());
    storage.set({
      folders: {},
      messages: ['ssh: connect to host 192.0.2.9 port 22: Connection timed out'],
      endsWith: 255,
    });
    startSftpTest(database, machineId);
    expect(await work()).toBe('failed');
    expect(endpoint()?.status).toBe('refused');
    expect(findings('sftp_login')).toEqual(['The storage refused the login']);
    expect(page()?.problem?.text).toContain('gave no result for the login');
    expect(await checkSftpLogin(reading())).toMatchObject({ skipped: expect.any(String) as string });
  });

  it('is no matter of a look at folders that is cut off, which starts no other look', async () => {
    await connect();
    watchFolder(database, { machineId, path: 'backups', label: '', expectedEverySeconds: day }, actor);
    storage.set({ folders: { '.': [], backups: [{ name: 'a' }] }, hangsUp: true });
    await checkSftpFolders(reading());
    expect(endpoint()?.status).toBe('working');
    expect(findings('sftp_login')).toEqual([]);
    expect(checkOf('sftp_folders')).toMatchObject({ state: 'unknown', differences: [] });
    database.delete(taskRequest).run();
    storage.set({ folders: { '.': [] } });
    await checkSftpLogin(reading());
    expect(database.select().from(taskRequest).all()).toEqual([]);
  });

  it('stops at another fingerprint until the owner has confirmed it', async () => {
    await connect();
    storage.set({ folders: {}, messages: ['Host key verification failed.'], endsWith: 255 });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe('host_key_changed');
    expect(findings('sftp_host_key')).toEqual([expect.stringContaining('another fingerprint')]);
    expect(checkOf('sftp_host_key')?.severity).toBe('critical');
    expect(await checkSftpLogin(reading())).toMatchObject({ skipped: expect.any(String) as string });
    const logins = storage.logins().length;

    showKey('B');
    startSftpHostKeyReading(database, machineId);
    await work();
    expect(storage.logins()).toHaveLength(logins);
    expect(endpoint()).toMatchObject({ hostKey: keyOf('A'), status: 'host_key_changed' });
    storage.set({ folders: { '.': [] } });
    expect(confirm('B')).toMatchObject({ ok: true });
    await work();
    expect(storage.knownHosts().at(-1)).toBe(`fleet-${machineId} ${keyOf('B')}`);
    expect(findings('sftp_host_key')).toEqual([]);
  });

  it('is no alert while the storage is only away', async () => {
    await connect();
    storage.set({
      folders: {},
      messages: ['ssh: connect to host 192.0.2.9 port 22: Connection timed out'],
      endsWith: 255,
    });
    await checkSftpLogin(reading());
    expect(endpoint()?.status).toBe('unreachable');
    expect(checkOf('sftp_login')).toMatchObject({ state: 'unknown', differences: [] });
    expect(database.select().from(notification).all()).toEqual([]);
    storage.set({ folders: { '.': [] } });
    database.delete(taskRequest).run();
    expect(await checkSftpLogin(reading())).toBeUndefined();
    expect(endpoint()?.status).toBe('working');
    // What was missed meanwhile is read at once.
    expect(
      database
        .select()
        .from(taskRequest)
        .all()
        .map(({ taskKey }) => taskKey)
        .sort(),
    ).toEqual(['sftp_folders_check', 'sftp_space_check']);
  });

  it('tells a login without SFTP, and a folder that cannot be opened, from a refused one', async () => {
    await connect();
    storage.set({ folders: {}, messages: [loggedIn, 'subsystem request failed on channel 0'], endsWith: 255 });
    await checkSftpLogin(reading());
    expect(findings('sftp_login')).toEqual(['The login works, but the storage cannot be read']);
    expect(page()?.problem?.text).toContain('does not start SFTP. The password may have expired');
    storage.set({ folders: {}, forbidden: ['.'] });
    await checkSftpLogin(reading());
    expect(page()?.problem?.text).toContain('the folder cannot be opened by this login');
    // Another task that works does not hide it, and the next login goes on by itself.
    watchFolder(database, { machineId, path: 'backups', label: '', expectedEverySeconds: day }, actor);
    storage.set({ folders: { backups: [{ name: 'a', time: now() }] }, forbidden: ['.'] });
    await checkSftpFolders(reading());
    expect(findings('sftp_login')).toEqual(['The login works, but the storage cannot be read']);
    expect(findings('sftp_folders')).toEqual([]);
  });

  it('shows and stores nothing that the server says', async () => {
    await connect();
    const greeting = `${password} \u001b[31m<script>alert(1)</script>`;
    storage.set({ folders: {}, messages: [greeting.repeat(5000), ...refused], endsWith: 5 });
    startSftpTest(database, machineId);
    await work();
    expect(endpoint()?.status).toBe('refused');
    expect(everythingStored()).not.toMatch(/horse|script|\\u001b/);
  });

  it('does not overwrite a login that was entered meanwhile', async () => {
    await connect();
    storage.set({ folders: {}, messages: refused, endsWith: 5 });
    const running = checkSftpLogin(reading());
    expect(save({ username: 'newer' })).toMatchObject({ ok: true });
    expect(await running).toMatchObject({ skipped: 'Its login was changed or refused in the meantime' });
    expect(endpoint()).toMatchObject({ username: 'newer', status: 'untested' });
  });

  it('ends when the worker stops, and leaves no process and no file', async () => {
    await connect();
    storage.set({ folders: {}, hangs: true });
    const stopping = new AbortController();
    const running = checkSftpLogin({ ...reading(), signal: stopping.signal });
    await vi.waitFor(() => expect(storage.requests().at(-1)).toMatchObject({ type: sftpRequests.init }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    stopping.abort(new Error('stopped'));
    await expect(running).rejects.toThrow('stopped');
    expect(openDirectories()).toEqual([]);
    expect(() => execFileSync('pgrep', ['-f', fakes])).toThrow('Command failed');
  });
});

describe('watched folders', () => {
  const watch = (path: string, expectedEverySeconds = day) =>
    watchFolder(database, { machineId, path, label: '', expectedEverySeconds }, actor);
  const look = async (folders: Parameters<typeof storage.set>[0]['folders']) => {
    storage.set({ folders });
    await checkSftpFolders(reading());
    return findings('sftp_folders');
  };

  beforeEach(async () => {
    await connect();
    watch('backups');
  });

  it('are late after one and a half times the interval', async () => {
    expect(await look({ backups: [{ name: 'a', time: now() - 1.4 * day }] })).toEqual([]);
    expect(await look({ backups: [{ name: 'a', time: now() - 1.6 * day }] })).toEqual(['No new files in backups']);
    expect(checkOf('sftp_folders')?.severity).toBe('warning');
    expect(await look({ backups: [] })).toEqual(['No new files in backups']);
    expect(await look({})).toEqual(['No new files in backups']);
    expect(await look({ backups: [{ name: 'b', time: now() }] })).toEqual([]);
  });

  it('are looked through with the folders inside, but not through links', async () => {
    const inside = { name: 'today', type: 'folder' as const, time: now() };
    expect(await look({ backups: [inside], 'backups/today': [{ name: 'deep', time: now() - hour }] })).toEqual([]);
    const link = { name: 'link', type: 'link' as const, time: now() };
    expect(await look({ backups: [link], 'backups/link': [{ name: 'deep', time: now() }] })).toEqual([
      'No new files in backups',
    ]);
  });

  it('are not fresh because of a folder that changed, or a file from the future', async () => {
    expect(
      await look({
        backups: [
          { name: 'empty', type: 'folder', time: now() },
          { name: 'later', time: now() + 400 * day },
        ],
        'backups/empty': [],
      }),
    ).toEqual(['No new files in backups']);
  });

  it('count only the backups of a restic repository', async () => {
    const parts = ['snapshots', 'data', 'keys', 'index'].map((name) => ({ name, type: 'folder' as const }));
    expect(
      await look({
        backups: [...parts, { name: 'config', time: now() }],
        'backups/snapshots': [{ name: 'aa', time: now() - 3 * day }],
        'backups/data': [{ name: 'bb', time: now() }],
      }),
    ).toEqual(['No new files in backups']);
  });

  it('are late when nothing new is in the part that Fleet may open, and say so', async () => {
    storage.set({
      folders: { backups: [{ name: 'lost+found', type: 'folder' }] },
      forbidden: ['backups/lost+found'],
    });
    await checkSftpFolders(reading());
    expect(findings('sftp_folders')).toEqual(['No new files in backups']);
    expect(checkOf('sftp_folders')?.differences[0]?.meaning).toContain('has no permission to open some folders inside');
  });

  it('are unknown and no alert when they have more than Fleet can look at', async () => {
    const files = Array.from({ length: 200_001 }, (_, index) => ({ name: `${index}` }));
    storage.set({ folders: { backups: files } });
    await checkSftpFolders(reading());
    expect(checkOf('sftp_folders')).toMatchObject({ state: 'unknown', differences: [] });
  });

  it('can use what the folders before them left', async () => {
    const small = Array.from({ length: 9 }, (_, index) => `small-${index}`);
    small.forEach((path) => watch(path));
    unwatchFolder(database, { machineId, path: 'backups' }, actor);
    watch('large');
    // More than a tenth of what Fleet looks at, and the new one comes last.
    const files = [...Array.from({ length: 25_000 }, (_, index) => ({ name: `${index}` })), { name: 'z', time: now() }];
    const fresh = [{ name: 'a', time: now() }];
    await look({ ...Object.fromEntries(small.map((path) => [path, fresh])), large: files });
    expect(findings('sftp_folders')).toEqual([]);
    expect(checkOf('sftp_folders')).toMatchObject({ state: 'ok', note: null });
  });

  it('are not called late before Fleet has looked', async () => {
    await look({ backups: [{ name: 'a', time: now() }] });
    watch('newer');
    expect(page()?.folders.find(({ path }) => path === 'newer')?.problem).toBe('was not looked at yet');
  });

  it('offer no name that is longer than a name can be', async () => {
    const long = { name: 'x'.repeat(300), type: 'folder' as const };
    storage.set({ folders: { '.': [long, { name: 'plain', type: 'folder' }] } });
    await checkSftpLogin(reading());
    expect(page()?.foundFolders).toEqual(['plain']);
  });

  it('keep a hostile name as text, and ask for it byte by byte', async () => {
    const name = '"; rm -rf * \n\u001b[2J../\u0000'.replace('/', '').replace('\u0000', '') + '\xff';
    await look({ backups: [{ name, type: 'folder' }], [`backups/${name}`]: [{ name: 'a', time: now() }] });
    expect(storage.requests()).toContainEqual({ type: sftpRequests.openDirectory, about: `backups/${name}` });
    expect(findings('sftp_folders')).toEqual([]);
    storage.set({
      folders: {
        '.': [
          { name, type: 'folder' },
          { name: 'plain', type: 'folder' },
        ],
      },
    });
    await checkSftpLogin(reading());
    expect(page()?.foundFolders).toEqual(['plain']);
  });

  it.each(['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty'])('can be called %s', async (path) => {
    unwatchFolder(database, { machineId, path: 'backups' }, actor);
    expect(watch(path)).toEqual({ ok: true });
    expect(page()?.folders).toMatchObject([{ path, problem: 'was not looked at yet' }]);
    await look({ [path]: [] });
    expect(page()?.folders).toMatchObject([{ path, problem: null, isLate: true }]);
    expect(findings('sftp_folders')).toEqual([`No new files in ${path}`]);
    storage.set({ folders: {}, forbidden: [path] });
    await checkSftpFolders(reading());
    expect(page()?.folders[0]?.problem).toBe('cannot be opened by this login');
    expect(checkOf('sftp_folders')?.note).toBe(`${path} cannot be opened by this login`);
    expect(unwatchFolder(database, { machineId, path }, actor)).toEqual({ ok: true });
    expect(page()?.folders).toEqual([]);
  });

  it('can be read again after what was saved about them got lost', async () => {
    database.$client.prepare(`update snapshot set payload = '{"folderProblems":{}}'`).run();
    expect(page()).toMatchObject({ folders: [{ path: 'backups' }], lastLogin: null });
    await look({ '.': [], backups: [{ name: 'a', time: now() }] });
    expect(findings('sftp_folders')).toEqual([]);
    expect(page()?.foldersReadAt).not.toBeNull();
    expect(removeSftpAccess(database, settings, machineId, actor)).toEqual({ ok: true });
  });

  it('can be changed and removed while Fleet looks', async () => {
    storage.set({ folders: { backups: [{ name: 'a', time: now() }] } });
    const running = checkSftpFolders(reading());
    unwatchFolder(database, { machineId, path: 'backups' }, actor);
    watch('newer');
    await running;
    expect(endpoint()?.watchedFolders.map(({ path }) => path)).toEqual(['newer']);
    expect(findings('sftp_folders')).toEqual([]);
  });

  it('have a limit, and take only a path that can be shown', () => {
    for (let count = 1; count < 50; count += 1) expect(watch(`folder-${count}`)).toEqual({ ok: true });
    expect(watch('one-more')).toMatchObject({ ok: false });
    expect(watch('backups', hour)).toEqual({ ok: true });
    const folder = { machineId, label: '', expectedEverySeconds: day };
    for (const path of ['', 'a\nb', 'a\u202eb', 'x'.repeat(1001)]) {
      expect(watchFolderSchema.safeParse({ ...folder, path }).success).toBe(false);
    }
  });
});

describe('the space', () => {
  const look = async (values: Partial<Parameters<typeof storage.set>[0]>) => {
    storage.set({ folders: { '.': [] }, extensions: [spaceExtension], ...values });
    await checkSftpSpace(reading());
  };
  beforeEach(async () => {
    await connect();
  });

  it('comes from the server, and counts what the login can use', async () => {
    expect(page()?.isSpaceRead).toBe(false);
    await look({ space: [100, 20, 15] });
    expect(page()?.isSpaceRead).toBe(true);
    expect(endpoint()).toMatchObject({ capacityGb: 95, capacitySource: 'detected' });
    expect(page()?.space).toMatchObject({ percent: 84 });
    expect(findings('sftp_space')).toEqual([]);
    await look({ space: [100, 15, 15] });
    expect(findings('sftp_space')).toEqual(['85% or more of the storage is full']);
    expect(checkOf('sftp_space')?.severity).toBe('warning');
    expect(saveSftpCapacity(database, { machineId, capacityGb: 5 }, actor)).toMatchObject({ ok: false });
  });

  it('is added up only when the server does not say it and the owner entered the size', async () => {
    const gigabyte = 1024 ** 3;
    const folders = {
      '.': [
        { name: 'a', size: 4 * gigabyte },
        { name: 'b', type: 'folder' as const },
      ],
      './b': [{ name: 'c', size: 5 * gigabyte }],
    };
    await look({ folders, extensions: [] });
    expect(checkOf('sftp_space')).toMatchObject({ state: 'not_checked' });
    expect(saveSftpCapacity(database, { machineId, capacityGb: 10 }, actor)).toEqual({ ok: true });
    await look({ folders, extensions: [] });
    expect(page()?.space).toMatchObject({ usedBytes: 9 * gigabyte, percent: 90, isComplete: true });
    expect(findings('sftp_space')).toEqual(['85% or more of the storage is full']);
    saveSftpCapacity(database, { machineId, capacityGb: 100 }, actor);
    await look({ folders, extensions: [], forbidden: ['./b'] });
    expect(checkOf('sftp_space')).toMatchObject({ state: 'not_checked', differences: [] });
  });

  it('stays an alert when the next look sees less', async () => {
    const full = { '.': [{ name: 'b', type: 'folder' as const }], './b': [{ name: 'c', size: 9 * 1024 ** 3 }] };
    saveSftpCapacity(database, { machineId, capacityGb: 10 }, actor);
    await look({ folders: full, extensions: [] });
    await look({ folders: full, extensions: [], forbidden: ['./b'] });
    expect(findings('sftp_space')).toEqual(['85% or more of the storage is full']);
    await look({ folders: { '.': [] }, extensions: [] });
    expect(findings('sftp_space')).toEqual([]);
  });

  it('stays an alert when the size is not known any more', async () => {
    saveSftpCapacity(database, { machineId, capacityGb: 10 }, actor);
    await look({ folders: { '.': [{ name: 'c', size: 9 * 1024 ** 3 }] }, extensions: [] });
    database.update(sftpEndpoint).set({ capacityGb: null, capacitySource: null }).run();
    await look({ extensions: [] });
    expect(findings('sftp_space')).toEqual(['85% or more of the storage is full']);
  });

  it('stays an alert when the server does not say it once', async () => {
    await look({ space: [100, 5, 5] });
    await look({});
    expect(findings('sftp_space')).toEqual(['85% or more of the storage is full']);
    expect(endpoint()).toMatchObject({ capacitySource: 'detected' });
  });

  it.each([
    [0, 0, 0],
    [10, 20, 5],
    [10, 5, 9],
  ])('is not believed when the numbers make no sense: %i, %i, %i', async (...space) => {
    await look({ space });
    expect(endpoint()?.capacityGb).toBeNull();
  });
});

describe('whether the login can change files', () => {
  const limits = 'limits@openssh.com';
  const rename = 'posix-rename@openssh.com';
  const own = { name: 'own', type: 'folder' as const, mode: 0o755, owner: 'backup' };
  it.each([
    ['only reading is offered', { extensions: [limits], entries: [own] }, true],
    [
      'the whole disk is read-only',
      { extensions: [limits, rename, spaceExtension], entries: [own], isReadOnly: true },
      true,
    ],
    ['a folder belongs to it', { extensions: [limits, rename], entries: [own] }, false],
    ['no folder belongs to it', { extensions: [limits, rename], entries: [{ ...own, owner: 'root' }] }, null],
    ['the server does not say enough', { extensions: [], entries: [own] }, null],
  ])('is known when %s', async (_what, { entries, ...values }, readOnly) => {
    await connect();
    storage.set({ folders: { '.': entries }, space: [10, 5, 5], ...values });
    await checkSftpLogin(reading());
    expect(endpoint()?.readOnly).toBe(readOnly);
  });
});

it('sends only what reads, in everything that Fleet does there', async () => {
  await connect();
  watchFolder(database, { machineId, path: 'backups', label: '', expectedEverySeconds: day }, actor);
  const folders = {
    '.': [{ name: 'backups', type: 'folder' as const }],
    backups: [{ name: 'a', time: now() }],
    './backups': [],
  };
  for (const extensions of [[spaceExtension], []]) {
    storage.set({ folders, extensions, space: [10, 5, 5] });
    await checkSftpLogin(reading());
    await checkSftpFolders(reading());
    await checkSftpSpace(reading());
    saveSftpCapacity(database, { machineId, capacityGb: 10 }, actor);
  }
  const allowed = Object.values(sftpRequests) as number[];
  expect(storage.requests().filter(({ type }) => !allowed.includes(type))).toEqual([]);
  expect(
    storage.requests().filter(({ type, about }) => type === sftpRequests.extended && about !== spaceExtension),
  ).toEqual([]);
  expect(storage.logins().every((parameters) => parameters.at(-1) === 'sftp' && parameters.includes('-s'))).toBe(true);
});

it('makes the machine healthy on the dashboard, and says when that was long ago', async () => {
  await connect();
  const statusAt = (time: number) => readMonitoring(database, { machineId, now: new Date(time) }).get(machineId);
  expect(statusAt(Date.now())).toMatchObject({ status: 'healthy', sources: [{ label: 'SFTP login', age: 'current' }] });
  expect(statusAt(Date.now() + day * 1000)?.sources).toMatchObject([{ age: 'old' }]);
});

it('checks the login, the folders and the space when the owner asks', async () => {
  await connect();
  database.delete(taskRequest).run();
  expect(checkNow(database, { machineId, actor, auditDirectory: undefined })).toMatchObject({ ok: true });
  const asked = database
    .select()
    .from(taskRequest)
    .where(and(eq(taskRequest.machineId, machineId)))
    .all();
  expect(asked.map(({ taskKey }) => taskKey).sort()).toEqual([
    'sftp_folders_check',
    'sftp_login_check',
    'sftp_space_check',
  ]);
  expect(readMachineChecks(database, machineId)).toMatchObject({ isChecked: true, isChecking: true });
});

it('writes the public key in the form of RFC 4716, as ssh-keygen reads it', () => {
  const directory = createTemporaryDirectory();
  const keyFile = join(directory, 'key');
  execFileSync('ssh-keygen', ['-q', '-t', 'rsa', '-b', '2048', '-N', '', '-C', 'fleet', '-f', keyFile]);
  const publicKey = readFileSync(`${keyFile}.pub`, 'utf8').trim();
  const file = join(directory, 'rfc');
  writeFileSync(file, toRfc4716(publicKey));
  expect(execFileSync('ssh-keygen', ['-i', '-f', file], { encoding: 'utf8' }).trim()).toBe(
    publicKey.split(' ').slice(0, 2).join(' '),
  );
  expect(
    Math.max(
      ...toRfc4716(publicKey)
        .split('\n')
        .map((line) => line.length),
    ),
  ).toBeLessThanOrEqual(72);
});
