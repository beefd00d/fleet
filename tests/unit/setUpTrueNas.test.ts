import { chmodSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, jobStep, location, machine, machineAddress } from '../../src/server/database/schema';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import { cancelJob, runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { logServerAccess, readLogServers, saveLogServer } from '../../src/server/logServers/logServers';
import { removeAddress } from '../../src/server/machines/addresses';
import { assignMachine } from '../../src/server/machines/changeMachine';
import { readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { parseWorkerSettings, queuedLoginsDirectoryIn, type WorkerSettings } from '../../src/server/settings';
import {
  readTrueNasLook,
  startCertificateReading,
  startSetupPreview,
  startTrueNasSetup,
} from '../../src/server/trueNas/trueNasSetup';
import {
  decideConnection,
  findTrueNasLogsProblem,
  findUndecided,
  isTrueNasJob,
  previewTrueNasSetupSchema,
  jobStepKeys,
  jobTypes,
  listTrueNasChanges,
  trueNasSetupJob,
  type JobType,
} from '../../src/shared';
import { cleanUp } from '../../src/worker/cleanUp';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { logReadToken, startFakeLogServer, type FakeLogServer } from '../fakeLogServer';
import { startFakePulse, type FakePulse } from '../fakePulse';
import { exampleAuthKey, exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import { startFakeTrueNas, type FakeTrueNas } from '../fakeTrueNas';
import { administrator, prepareForSetup, pulseSecret, temporaryKeyText, type FakeSystem } from '../fakeTrueNasSetup';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

// The pauses between tries, which are long for a real system.
vi.mock('node:timers/promises', async (load) => {
  const timers = await load<typeof import('node:timers/promises')>();
  const longestPause = 5;
  const wait = (pause: number, value: unknown, options: object) =>
    timers.setTimeout(Math.min(pause, longestPause), value, options);
  return { ...timers, setTimeout: wait };
});

const actor = 'owner@example.dev';
const address = '127.0.0.1';
const secrets = ['t'.repeat(64), logReadToken, pulseSecret, exampleAuthKey, 'tskey-auth-kSecret'];

let database: Database;
let settings: WorkerSettings;
let trueNas: FakeTrueNas;
let system: FakeSystem;
let pulse: FakePulse;
let tailscale: FakeTailscale;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;
let dataDirectory: string;
let output: string[];

beforeEach(async () => {
  output = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((text) => output.push(String(text)) > 0);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  trueNas = await startFakeTrueNas();
  pulse = await startFakePulse();
  tailscale = await startFakeTailscale();
  onTestFinished(async () => {
    await Promise.all([trueNas.stop(), pulse.stop(), tailscale.stop()]);
  });
  system = prepareForSetup(trueNas);
  dataDirectory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: dataDirectory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
    FLEET_TAILSCALE_CLIENT_ID: exampleClient.clientId,
    FLEET_TAILSCALE_CLIENT_SECRET: exampleClient.clientSecret,
  });
  database = await createDatabase();
  machines = prepareMachines(database);
  machineId = machines.addMachine({
    name: 'granite',
    kind: 'dedicated',
    primaryRoleId: machines.trueNas.id,
    lifecycle: 'active',
  }).id;
  addAddress(machineId);
  savePulseAccess(database, settings, pulse.access, actor);
});

const addAddress = (id: string, host = address) =>
  database
    .insert(machineAddress)
    .values({
      machineId: id,
      address: host,
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    })
    .run();

const options = () => ({ actor, settings });
const jobIdOf = (result: { ok: true; jobId: string } | { ok: false; problem: string }) => {
  if (!result.ok) throw new Error(result.problem);
  return result.jobId;
};

/** As the worker does with the next job in the queue. */
async function work(stopping = new AbortController().signal) {
  const next = claimJob(database, jobTypes);
  if (!next) throw new Error('There is no job in the queue');
  await runJob(next, { database, settings, definitions: jobDefinitions, stopping });
}

const preview = (change: { username?: string; apiKey?: string; fingerprint?: string } = {}) =>
  startSetupPreview(
    database,
    {
      machineId,
      address,
      port: trueNas.port,
      username: administrator,
      apiKey: temporaryKeyText,
      fingerprint: trueNas.fingerprint,
      ...change,
    },
    options(),
  );

async function look(change: Parameters<typeof preview>[0] = {}) {
  const jobId = jobIdOf(preview(change));
  await work();
  return { jobId, look: readTrueNasLook(database, jobId, settings) };
}

async function readPlan() {
  const { jobId, look: found } = await look();
  if (found.state !== 'plan') throw new Error(JSON.stringify(found));
  return { jobId, plan: found.plan };
}

const approve = (previewJobId: string, withoutTailscale = false, replacedConnectionId: string | null = null) =>
  startTrueNasSetup(
    database,
    { previewJobId, apiKey: temporaryKeyText, withoutTailscale, replacedConnectionId },
    options(),
  );

async function setUp(withoutTailscale = false) {
  const { jobId: previewJobId } = await readPlan();
  const jobId = jobIdOf(approve(previewJobId, withoutTailscale));
  await work();
  return show(jobId);
}

function show(jobId: string) {
  const shown = readJob(database, jobId, settings);
  if (!shown) throw new Error('There is no job');
  return {
    ...shown,
    states: Object.fromEntries(shown.steps.map(({ key, state }) => [key, state])),
    notes: shown.steps.map(({ note }) => note ?? '').join('\n'),
    log: readJobLog(database, jobId, null)
      .lines.map(({ text }) => text)
      .join('\n'),
  };
}

/** Nothing that Fleet keeps or writes has a key, and no sealed file is left. */
function expectNoSecret() {
  const kept = JSON.stringify([
    database.select().from(job).all(),
    database.select().from(jobStep).all(),
    database.select().from(event).all(),
    database.select().from(machine).all(),
    output,
  ]);
  for (const secret of secrets) expect(kept).not.toContain(secret);
  expect(listSealed()).toEqual([]);
  const files = readdirSync(dataDirectory, { recursive: true, withFileTypes: true }).filter((one) => one.isFile());
  for (const { parentPath, name } of files) {
    const content = readFileSync(join(parentPath, name), 'latin1');
    for (const secret of secrets) expect(content).not.toContain(secret);
  }
}

function listSealed(): string[] {
  try {
    return readdirSync(queuedLoginsDirectoryIn(dataDirectory));
  } catch {
    return [];
  }
}

const methods = () => system.changes.map(({ method }) => method);
const keyNames = () => system.apiKeys.map(({ name }) => name);

describe('looking', () => {
  it('reads the certificate without sending anything', async () => {
    const jobId = jobIdOf(startCertificateReading(database, { machineId, address, port: trueNas.port }, options()));
    expect(readTrueNasLook(database, jobId, settings)).toEqual({ state: 'looking' });
    await work();
    expect(readTrueNasLook(database, jobId, settings)).toEqual({
      state: 'certificate',
      fingerprint: trueNas.fingerprint,
    });
    expect(trueNas.received).toEqual([]);
    expect(show(jobId).temporaryKey).toBeNull();
  });

  it('names exactly the changes, and makes none', async () => {
    const { plan, jobId } = await readPlan();
    expect(listTrueNasChanges(plan, { withoutTailscale: false })).toEqual([
      expect.stringContaining('installs the app "Tailscale", version 1.4.38'),
      expect.stringContaining('creates the user "pulse" without a password'),
      expect.stringContaining('creates the API key "fleet-pulse"'),
      expect.stringContaining('adds "granite"'),
    ]);
    expect(plan.problems).toEqual([]);
    expect(system.changes).toEqual([]);
    expect(pulse.connections).toEqual([]);
    expect(tailscale.created).toEqual([]);
    expect(show(jobId).temporaryKey).toEqual({
      isGone: false,
      text: expect.stringContaining('The temporary key "fleet-setup" still exists on TrueNAS'),
    });
    expectNoSecret();
  });

  it('sends the key to no other certificate', async () => {
    const { look: found } = await look({ fingerprint: `${'AB:'.repeat(31)}AB` });
    expect(found).toMatchObject({ state: 'failed', problem: expect.stringContaining('a different certificate') });
    expect(trueNas.received).toEqual([]);
    expectNoSecret();
  });

  it('refuses a key that is wrong, and one that is not of a full administrator', async () => {
    const wrong = await look({ apiKey: `8-${'t'.repeat(64)}` });
    expect(wrong.look).toMatchObject({ state: 'failed', problem: expect.stringContaining('refuses the API key') });
    expect(show(wrong.jobId).temporaryKey?.text).toContain('refused a login of this user');
    for (const roles of [['READONLY_ADMIN'], ['SHARING_ADMIN'], []]) {
      system.users = [{ id: 33, username: administrator, roles, locked: false }];
      const { look: found } = await look();
      expect(found).toMatchObject({ state: 'failed', problem: expect.stringContaining("not an administrator's key") });
    }
    expect(system.changes).toEqual([]);
    expectNoSecret();
  });

  it.each<[string, () => void, string]>([
    ['without a pool for apps', () => (system.pool = null), 'no pool for apps yet'],
    ['without the catalog', () => (system.isCatalogThere = false), 'in its catalog'],
    ['with an app that does not run', () => addApp({ state: 'STOPPED' }), 'is not running (STOPPED)'],
    ['with an app in userspace', () => addApp({ userspace: true }), '"Userspace" off'],
    ['with an app without the network of the host', () => addApp({ hostNetwork: false }), '"Host Network" on'],
  ])('goes on %s only when the owner says so', async (_, prepare, problem) => {
    prepare();
    const { plan, jobId } = await readPlan();
    expect(plan.tailscale).toMatchObject({ action: 'blocked', problem: expect.stringContaining(problem) });
    expect(approve(jobId)).toMatchObject({ ok: false, problem: expect.stringContaining(problem) });
    expect(listSealed()).toEqual([]);
    const setupId = jobIdOf(approve(jobId, true));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded', states: { truenas_tailscale: 'skipped' } });
    expect(methods()).not.toContain('app.create');
  });

  it('says what else keeps it from a setup, and starts none', async () => {
    system.users.push({ id: 50, username: 'pulse', roles: ['FULL_ADMIN'], locked: false });
    const { plan, jobId } = await readPlan();
    expect(plan.problems).toEqual([expect.stringContaining('whose permissions are not exactly "Readonly Admin"')]);
    expect(approve(jobId, true)).toMatchObject({ ok: false });
    pulse.isWorking = false;
    expect((await readPlan()).plan.problems).toEqual([expect.stringContaining('Pulse')]);
  });

  it('starts only for a TrueNAS system in use, at one of its addresses, and one at a time', async () => {
    const { id: other } = machines.addMachine({ name: 'basalt', lifecycle: 'active' });
    addAddress(other, '192.0.2.7');
    const place = { address, port: trueNas.port };
    const refusal = { ok: false, problem: expect.any(String) };
    expect(startCertificateReading(database, { ...place, machineId: other }, options())).toEqual(refusal);
    expect(startCertificateReading(database, { ...place, machineId, address: '192.0.2.9' }, options())).toEqual(
      refusal,
    );
    const { jobId } = await readPlan();
    expect(preview()).toMatchObject({ ok: true });
    expect(approve(jobId)).toEqual(refusal);
    await work();
    const mainRole = database.select().from(machine).where(eq(machine.id, other)).get()?.primaryRoleId;
    database.update(machine).set({ primaryRoleId: mainRole }).where(eq(machine.id, machineId)).run();
    expect(approve(jobId)).toEqual(refusal);
    expect(preview()).toEqual(refusal);
    expect(listSealed()).toEqual([]);
  });
});

const addApp = (change: Partial<FakeSystem['apps'][number]> = {}) =>
  system.apps.push({
    name: 'tailscale',
    state: 'RUNNING',
    metadata: { name: 'tailscale' },
    userspace: false,
    hostNetwork: true,
    ...change,
  });

describe('setting up', () => {
  it('makes the approved changes, gives Pulse the key, and deletes the temporary one', async () => {
    const done = await setUp();
    expect(done).toMatchObject({ state: 'succeeded', canRunAgain: false, temporaryKey: { isGone: true } });
    expect(system.changes).toEqual([
      {
        method: 'app.create',
        sent: {
          app_name: 'tailscale',
          catalog_app: 'tailscale',
          train: 'community',
          version: '1.4.38',
          values: {
            TZ: 'Etc/UTC',
            tailscale: { hostname: 'granite', auth_key: exampleAuthKey, userspace: false },
            network: { host_network: true },
          },
        },
      },
      {
        method: 'user.create',
        sent: expect.objectContaining({ username: 'pulse', group: 41, group_create: false, password_disabled: true }),
      },
      { method: 'api_key.create', sent: { name: 'fleet-pulse', username: 'pulse' } },
      { method: 'api_key.delete', sent: 7 },
    ]);
    expect(tailscale.created).toEqual([
      expect.objectContaining({
        capabilities: {
          devices: { create: { reusable: false, ephemeral: false, preauthorized: true, tags: ['tag:server'] } },
        },
      }),
    ]);
    expect(pulse.connections).toEqual([
      expect.objectContaining({
        name: 'granite',
        host: address,
        port: trueNas.port,
        username: 'pulse',
        apiKey: expect.stringContaining(pulseSecret),
        fingerprint: trueNas.fingerprint,
        insecureSkipVerify: true,
      }),
    ]);
    expect(keyNames()).toEqual(['fleet-pulse']);
    expectNoSecret();
  });

  it('changes nothing but the temporary key the second time', async () => {
    await setUp();
    system.changes = [];
    system.apiKeys.push({ id: 7, name: 'fleet-setup', username: administrator, key: temporaryKeyText });
    trueNas.keys.push({ username: administrator, key: temporaryKeyText });
    const { plan } = await readPlan();
    expect(listTrueNasChanges(plan, { withoutTailscale: false })).toEqual([]);
    expect(await setUp()).toMatchObject({ state: 'succeeded', temporaryKey: { isGone: true } });
    expect(system.changes).toEqual([{ method: 'api_key.delete', sent: 7 }]);
    expect(pulse.connections).toHaveLength(1);
  });

  it('stops before a change that the owner has not seen', async () => {
    addApp();
    const { jobId: previewJobId, plan } = await readPlan();
    expect(plan.tailscale).toEqual({ action: 'none' });
    system.apps = [];
    const setupId = jobIdOf(approve(previewJobId));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'failed', states: { truenas_check: 'failed' } });
    expect(show(setupId).notes).toContain('Something has changed since you approved the changes');
    expect(system.changes).toEqual([]);
  });

  it('replaces only its own key, and corrects a connection that does not work', async () => {
    system.users.push({ id: 50, username: 'pulse', roles: ['READONLY_ADMIN'], locked: false });
    system.apiKeys.push({ id: 8, name: 'fleet-pulse', username: 'pulse', key: '8-old' });
    system.apiKeys.push({ id: 9, name: 'mine', username: 'pulse', key: '9-mine' });
    pulse.connections = [
      {
        id: 'truenas-1',
        name: 'nas',
        host: `https://${address}:${trueNas.port}`,
        port: 443,
        username: 'pulse',
        apiKey: '8-old',
        fingerprint: '',
        insecureSkipVerify: false,
      },
    ];
    pulse.canLogIn = ({ apiKey }) => apiKey.includes(pulseSecret);
    const { plan } = await readPlan();
    expect(listTrueNasChanges(plan, { withoutTailscale: true })).toEqual([
      expect.stringContaining('deletes the old API key "fleet-pulse"'),
      expect.stringContaining('creates the API key "fleet-pulse"'),
      expect.stringContaining(`changes the connection "nas" to ${address}:${trueNas.port}`),
    ]);
    expect(await setUp(true)).toMatchObject({ state: 'succeeded' });
    expect(keyNames()).toEqual(['mine', 'fleet-pulse']);
    expect(pulse.connections).toMatchObject([{ id: 'truenas-1', name: 'nas', fingerprint: trueNas.fingerprint }]);
  });

  it('takes the new key back when Pulse cannot use it', async () => {
    pulse.canLogIn = () => false;
    const failed = await setUp();
    expect(failed).toMatchObject({ state: 'failed', states: { truenas_pulse: 'failed' } });
    expect(failed.notes).toContain('Pulse cannot reach TrueNAS');
    expect(failed.notes).toContain('Fleet deleted the API key "fleet-pulse" again');
    expect(failed.temporaryKey).toMatchObject({ isGone: false, text: expect.stringContaining('still exists') });
    expect(keyNames()).toEqual(['fleet-setup']);
    expect(pulse.connections).toEqual([]);
    expectNoSecret();
  });

  it.each<[string, () => void, string]>([
    ['TrueNAS cannot install the app', () => (system.installation = 'FAILED'), 'Failed to pull the image'],
    ['the app does not join', () => (system.stateAfterInstallation = 'CRASHED'), 'did not join your tailnet'],
    ['Tailscale gives no key', () => (tailscale.hasKeysScope = false), 'installed nothing'],
  ])('stops when %s, and says what to do by hand', async (_, prepare, problem) => {
    prepare();
    const failed = await setUp();
    expect(failed).toMatchObject({
      state: 'failed',
      states: { truenas_tailscale: 'failed', truenas_user: 'pending' },
      temporaryKey: { isGone: false },
    });
    expect(failed.notes).toContain(problem);
    expect(failed.notes).toContain('choose to continue without it');
    expect(methods()).not.toContain('user.create');
    expectNoSecret();
  });

  it('believes only a refused login that the temporary key is gone', async () => {
    system.deletesKeys = false;
    const failed = await setUp();
    expect(failed).toMatchObject({ state: 'failed', temporaryKey: { isGone: false } });
    expect(failed.notes).toContain('The temporary key still works');
    expect(failed.temporaryKey?.text).toContain('still exists on TrueNAS');
  });

  it('says that the key was refused when it is revoked in the middle', async () => {
    const createUser = trueNas.handlers['user.create'];
    trueNas.handlers['user.create'] = (parameters, username) => {
      trueNas.keys = [];
      return createUser?.(parameters, username);
    };
    const failed = await setUp();
    expect(failed).toMatchObject({ state: 'failed', states: { truenas_user: 'succeeded', truenas_pulse: 'failed' } });
    expect(failed.temporaryKey?.text).toContain('refused a login of this user');
    expectNoSecret();
  });
});

describe('a TrueNAS that lies or is slow', () => {
  const echoed = (length: number) => `${'x'.repeat(length)} ${temporaryKeyText} ${'t'.repeat(64)}`;

  it('can bring a key into nothing that Fleet keeps', async () => {
    trueNas.handlers['docker.config'] = () => ({ pool: temporaryKeyText });
    system.apiKeys = system.apiKeys.map((one) => ({ ...one, name: `fleet ${temporaryKeyText}` }));
    const { plan } = await readPlan();
    expect(plan.tailscale).toMatchObject({ pool: '[hidden]' });
    expectNoSecret();
    // Also where the text is cut in the middle of the key.
    for (const length of [0, 150, 180]) {
      trueNas.handlers['docker.config'] = () => {
        throw new Error(echoed(length));
      };
      expect((await look()).look.state).toBe('failed');
      expect(JSON.stringify([output, database.select().from(jobStep).all()])).not.toContain('tttttttt');
    }
  });

  it('cannot hide a key in invisible signs', async () => {
    trueNas.handlers['docker.config'] = () => ({ pool: temporaryKeyText.replace(/t{32}$/, `\u200b${'t'.repeat(32)}`) });
    await readPlan();
    expect(JSON.stringify(database.select().from(job).all())).not.toContain('tttttttt');
  });

  it('does not make a key dead that it asks a second factor for', async () => {
    trueNas.loginResult = 'OTP_REQUIRED';
    const { look: found } = await look();
    expect(found).toMatchObject({ temporaryKey: expect.stringContaining('could not log in') });
  });

  it('can bring no key into the log when the one for Pulse cannot be taken back', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId, true));
    pulse.canLogIn = () => {
      trueNas.handlers['api_key.query'] = () => {
        throw new Error(`${echoed(150)} ${pulseSecret}`);
      };
      return false;
    };
    await work();
    expect(show(jobId).notes).toContain('may still have the API key "fleet-pulse"');
    expect(JSON.stringify([output, database.select().from(jobStep).all()])).not.toMatch(/t{8}|p{8}/);
    expectNoSecret();
  });

  it('takes back a key that TrueNAS makes only after Fleet stopped waiting', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId, true));
    const stopping = new AbortController();
    const create = trueNas.handlers['api_key.create'];
    const list = trueNas.handlers['api_key.query'];
    let looks = 0;
    trueNas.handlers['api_key.create'] = () => {
      stopping.abort();
      looks = 1;
      return null;
    };
    trueNas.handlers['api_key.query'] = (parameters, username) => {
      if (looks > 0) looks += 1;
      if (looks === 4) create?.([{ name: 'fleet-pulse', username: 'pulse' }], administrator);
      return list?.(parameters, username);
    };
    await work(stopping.signal);
    expect(show(jobId).state).toBe('interrupted');
    expect(keyNames()).toEqual(['fleet-setup']);
  });

  it('can still be installing the app when it fails in the middle, and the owner hears that', async () => {
    const list = trueNas.handlers['core.get_jobs'];
    let calls = 0;
    trueNas.handlers['core.get_jobs'] = (parameters, username) => {
      calls += 1;
      if (calls === 1) throw new Error('[EFAULT] busy');
      return list?.(parameters, username);
    };
    const failed = await setUp();
    expect(failed.notes).toContain('may still be installing the app');
    expect(failed.notes).toContain('choose to continue without it');
  });

  it.each(['OTP_REQUIRED', 'EXPIRED'])('proves nothing about the key with the answer %s', async (answer) => {
    system.deletesKeys = false;
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId, true));
    const remove = trueNas.handlers['api_key.delete'];
    trueNas.handlers['api_key.delete'] = (parameters, username) => {
      trueNas.loginResult = answer;
      return remove?.(parameters, username);
    };
    await work();
    expect(show(jobId)).toMatchObject({ state: 'failed', temporaryKey: { isGone: false } });
  });

  it('does not call a key deleted that TrueNAS refused to delete', async () => {
    trueNas.handlers['api_key.delete'] = () => {
      trueNas.keys = [];
      throw new Error('[EPERM] no');
    };
    const failed = await setUp(true);
    expect(failed).toMatchObject({ state: 'failed', temporaryKey: { isGone: false } });
    expect(failed.temporaryKey?.text).toContain('refused a login of this user');
  });

  it('is believed when the deletion works a moment later', async () => {
    let logins = 0;
    const remove = trueNas.handlers['api_key.delete'];
    trueNas.handlers['api_key.delete'] = (parameters, username) => {
      const before = [...trueNas.keys];
      const answer = remove?.(parameters, username);
      const after = trueNas.keys;
      Object.defineProperty(trueNas, 'keys', { configurable: true, get: () => ((logins += 1) > 1 ? after : before) });
      return answer;
    };
    expect(await setUp(true)).toMatchObject({ state: 'succeeded', temporaryKey: { isGone: true } });
  });

  it('that never answers leaves the key as it is, and Fleet does not claim to know it', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    await trueNas.stop();
    await work();
    expect(show(jobId).temporaryKey?.text).toContain('could not log in with the temporary key');
  });
});

it('does not take another system behind the same public address for this one', async () => {
  trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
  const at = { host: address, port: 443, username: 'pulse', apiKey: '8-b', fingerprint: '', insecureSkipVerify: true };
  pulse.connections = [{ id: 'truenas-1', name: 'other', ...at }];
  expect((await readPlan()).plan.pulse).toEqual({ action: 'add', name: 'granite' });
  // At its other addresses, this system answers at the port of its web page.
  addAddress(machineId, '100.64.0.7');
  pulse.connections = [{ id: 'truenas-1', name: 'granite', ...at, host: '100.64.0.7' }];
  expect((await readPlan()).plan.pulse).toEqual({ action: 'none' });
});

it('takes no key for a user, because a user is saved', () => {
  const place = { machineId, address, port: 443, fingerprint: trueNas.fingerprint, apiKey: temporaryKeyText };
  expect(previewTrueNasSetupSchema.safeParse({ ...place, username: administrator }).success).toBe(true);
  expect(previewTrueNasSetupSchema.safeParse({ ...place, username: temporaryKeyText }).success).toBe(false);
});

it('erases the key while the end of a job waits for a full disk', async () => {
  for (const isFailing of [false, true]) {
    if (isFailing) trueNas.keys = [];
    const jobId = jobIdOf(preview());
    database.$client
      .exec(`CREATE TRIGGER full BEFORE UPDATE OF status ON job_step WHEN NEW.status IN ('succeeded', 'failed')
      BEGIN SELECT RAISE(ABORT, 'full'); END`);
    const ending = work();
    await vi.waitFor(() => expect(trueNas.received.length).toBeGreaterThan(0));
    await vi.waitFor(() => expect(listSealed()).toEqual([]));
    expect(show(jobId).state).toBe('running');
    database.$client.exec('DROP TRIGGER full');
    await ending;
  }
});

it('leaves a connection of Pulse to another system at the same address alone, and shows one that is off', async () => {
  const other = {
    id: 'truenas-1',
    name: 'other',
    host: address,
    port: 9443,
    username: 'pulse',
    apiKey: '8-old',
    fingerprint: '',
    insecureSkipVerify: true,
  };
  pulse.connections = [other];
  expect((await readPlan()).plan.pulse).toEqual({ action: 'add', name: 'granite' });
  pulse.connections = [Object.assign({ ...other, port: trueNas.port }, { enabled: false })];
  const { plan, jobId } = await readPlan();
  expect(listTrueNasChanges(plan, { withoutTailscale: true }).at(-1)).toContain('is turned on');
  // Another one with the same name is not the approved one.
  pulse.connections = pulse.connections.map((one) => ({ ...one, id: 'truenas-9' }));
  const setupId = jobIdOf(approve(jobId, true));
  await work();
  expect(show(setupId)).toMatchObject({ state: 'failed', states: { truenas_check: 'failed' } });
  expect(system.changes).toEqual([]);
});

describe('a connection that Pulse has already', () => {
  /** Runs `act` before the answer of a method of TrueNAS. */
  const keepAnswer = (method: string, act: () => void) => {
    const handle = trueNas.handlers[method];
    return (parameters: unknown[], username: string) => {
      act();
      return handle?.(parameters, username);
    };
  };
  const otherFingerprint = `${'AB:'.repeat(31)}AB`;
  const saved = (change: Partial<FakePulse['connections'][number]>) => ({
    id: 'truenas-1',
    name: 'basalt',
    host: 'nas.example.dev',
    port: 443,
    username: 'pulse',
    apiKey: '8-old',
    fingerprint: '',
    insecureSkipVerify: true,
    ...change,
  });
  const addPulseKey = () => {
    system.users.push({ id: 50, username: 'pulse', roles: ['READONLY_ADMIN'], locked: false });
    system.apiKeys.push({ id: 8, name: 'fleet-pulse', username: 'pulse', key: '8-old' });
  };
  const planWith = async (change: Parameters<typeof saved>[0]) => {
    pulse.connections = [saved(change)];
    return (await readPlan()).plan;
  };

  it.each([
    ['a hostname', { host: 'nas.example.dev' }],
    ['an IPv6 address', { host: 'https://[2001:db8::5]:8443/' }],
    ['another port outside', { host: address, port: 9443 }],
  ])('is this system by its certificate, under %s', async (_, place) => {
    addPulseKey();
    const fingerprint = trueNas.fingerprint.replaceAll(':', '').toLowerCase();
    const plan = await planWith({ ...place, fingerprint });
    expect(plan).toMatchObject({ user: 'none', key: 'none', pulse: { action: 'none' }, unsure: [] });
    // Two systems can share a certificate, so one that does not work is not changed without being asked.
    pulse.canLogIn = () => false;
    expect(await planWith({ ...place, fingerprint })).toMatchObject({
      pulse: { action: 'add' },
      unsure: [{ id: 'truenas-1', state: 'broken' }],
    });
    // Pulse does not compare it then, so it can be an old one.
    pulse.canLogIn = () => true;
    expect((await planWith({ ...place, fingerprint, insecureSkipVerify: false })).unsure).toHaveLength(1);
  });

  it('is found at an IPv6 address however it is written', async () => {
    trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
    addAddress(machineId, 'fd7a:115c:a1e0::7');
    for (const host of ['fd7a:115c:a1e0::7', '[fd7a:115c:a1e0:0::7]', 'https://[FD7A:115C:A1E0::7]:443/ui']) {
      expect((await planWith({ host })).pulse).toEqual({ action: 'none' });
    }
    expect((await planWith({ host: '[fd7a:115c:a1e0::7]:8443' })).unsure).toMatchObject([
      { host: '[fd7a:115c:a1e0::7]', port: 8443, state: 'works' },
    ]);
  });

  it('is not this system at another public address, or a private one that is not in the home of Fleet', async () => {
    trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
    for (const host of ['203.0.113.9', '192.168.1.20']) {
      addAddress(machineId, host);
      expect((await planWith({ host })).pulse).toEqual({ action: 'add', name: 'granite' });
      expect((await planWith({ host })).unsure).toHaveLength(1);
    }
    const { id: centralId } = machines.addMachine({
      name: 'harbor',
      isCentral: true,
      lifecycle: 'active',
      hosting: 'home',
    });
    const locationId = database.select().from(machine).where(eq(machine.id, centralId)).get()?.locationId;
    database.update(machine).set({ isHomeGateway: true }).where(eq(machine.id, centralId)).run();
    database.update(machine).set({ hosting: 'home', locationId }).where(eq(machine.id, machineId)).run();
    expect((await planWith({ host: '192.168.1.20' })).pulse).toEqual({ action: 'none' });
    // Without Fleet as its gateway, Pulse can have another machine at that address.
    database.update(machine).set({ isHomeGateway: false }).where(eq(machine.id, centralId)).run();
    expect((await planWith({ host: '192.168.1.20' })).unsure).toHaveLength(1);
  });

  it('is asked about when it works with another certificate, such as one of a proxy', async () => {
    addPulseKey();
    for (const place of [{ host: address, port: trueNas.port }, {}]) {
      const plan = await planWith({ ...place, fingerprint: otherFingerprint });
      expect(plan).toMatchObject({ key: 'replace', pulse: { action: 'add' }, unsure: [{ state: 'works' }] });
      expect(findUndecided(plan)).toContain('"basalt", which currently works');
    }
  });

  it('is no question when it leads to another TrueNAS system of Fleet on the tailnet', async () => {
    addPulseKey();
    const { id } = machines.addMachine({
      name: 'basalt',
      primaryRoleId: machines.trueNas.id,
      tailnetName: 'basalt.tail1234.ts.net',
      lifecycle: 'active',
    });
    addAddress(id, '100.64.0.9');
    for (const host of ['100.64.0.9', 'Basalt.tail1234.ts.net.']) {
      expect(await planWith({ host, fingerprint: otherFingerprint })).toMatchObject({
        unsure: [],
        notes: [],
      });
    }
  });

  it('that can lose its key is named in the change that the owner approves', async () => {
    addPulseKey();
    pulse.connections = [saved({}), saved({ id: 'truenas-2', name: 'marble', host: 'marble.example.dev' })];
    const { jobId, plan } = await readPlan();
    const [deletion] = listTrueNasChanges(decideConnection(plan, 'truenas-1'), { withoutTailscale: true });
    expect(deletion).toContain('stops working. In Pulse, this may be "marble"');
    // One more than the owner has seen stops the job.
    const known = pulse.connections;
    pulse.connections = [...pulse.connections, saved({ id: 'truenas-3', name: 'slate', host: 'slate.example.dev' })];
    const setupId = jobIdOf(approve(jobId, true, 'truenas-1'));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'failed' });
    expect(system.changes).toEqual([]);
    pulse.connections = known;
    const nextId = jobIdOf(approve((await readPlan()).jobId, true, 'truenas-1'));
    await work();
    expect(show(nextId)).toMatchObject({ state: 'succeeded' });
  });

  it('loses no key while Fleet cannot tell it apart, until the owner says which it is', async () => {
    addPulseKey();
    pulse.connections = [saved({})];
    const { jobId, plan } = await readPlan();
    expect(plan).toMatchObject({ key: 'replace', unsure: [{ id: 'truenas-1', state: 'works' }] });
    const refusal = { ok: false, problem: expect.stringContaining('"basalt", which currently works') };
    expect(approve(jobId, true)).toEqual(refusal);
    expect(approve(jobId, true, 'truenas-7')).toMatchObject({ ok: false });
    expect(listSealed()).toEqual([]);
    const setupId = jobIdOf(approve(jobId, true, 'truenas-1'));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded' });
    expect(pulse.connections).toEqual([
      expect.objectContaining({ id: 'truenas-1', host: address, fingerprint: trueNas.fingerprint }),
    ]);
    expect(keyNames()).toEqual(['fleet-pulse']);
  });

  it('stops the job before the key is deleted when it appears after the approval', async () => {
    addPulseKey();
    const { jobId } = await readPlan();
    pulse.connections = [saved({})];
    const setupId = jobIdOf(approve(jobId, true));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'failed' });
    expect(system.changes).toEqual([]);
  });

  it('of this system that does not work and is not changed is named too', async () => {
    addPulseKey();
    addAddress(machineId, '100.64.0.7');
    trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
    const off = { enabled: false };
    const first = Object.assign(saved({ name: 'first', host: address, port: trueNas.port }), off);
    const second = Object.assign(saved({ id: 'truenas-2', name: 'second', host: '100.64.0.7' }), off);
    pulse.connections = [first, second, saved({ id: 'truenas-3', name: 'marble' })];
    const { plan } = await readPlan();
    const textOf = (id: string) => listTrueNasChanges(decideConnection(plan, id), { withoutTailscale: true })[0];
    expect(plan).toMatchObject({ pulse: { action: 'update', name: 'first' }, losingKey: ['second'] });
    // In one order, whatever the order of Pulse is.
    pulse.connections = pulse.connections.toReversed();
    const { plan: reversed } = await readPlan();
    expect(listTrueNasChanges(decideConnection(reversed, 'truenas-3'), { withoutTailscale: true })[0]).toBe(
      textOf('truenas-3'),
    );
    expect(textOf('truenas-3')).toContain('In Pulse, this may be "first" and "second"');
  });

  it('is still the approved one when it is found to be this system in between', async () => {
    addPulseKey();
    trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
    pulse.connections = [Object.assign(saved({ host: '100.64.0.7' }), { enabled: false })];
    const { jobId } = await readPlan();
    const setupId = jobIdOf(approve(jobId, true, 'truenas-1'));
    addAddress(machineId, '100.64.0.7');
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded' });
  });

  it.each(['look', 'job'])('is still the approved one when Pulse could not test it during the %s', async (moment) => {
    addPulseKey();
    pulse.connections = [saved({})];
    const failing = ['truenas-1'];
    pulse.failingTests = moment === 'look' ? failing : [];
    const { jobId, plan } = await readPlan();
    expect(findUndecided(plan)).toContain(moment === 'look' ? 'which Pulse could not test' : 'which currently works');
    const setupId = jobIdOf(approve(jobId, true, 'truenas-1'));
    pulse.failingTests = moment === 'job' ? failing : [];
    // The test after the change has to work.
    trueNas.handlers['api_key.create'] = keepAnswer('api_key.create', () => {
      pulse.failingTests = [];
    });
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded' });
  });

  it('of this system is found although Pulse fails to test one before it', async () => {
    const own = { host: address, port: trueNas.port };
    pulse.failingTests = ['truenas-1'];
    const tied = saved({ fingerprint: trueNas.fingerprint });
    pulse.connections = [tied, saved({ id: 'truenas-2', ...own })];
    expect((await readPlan()).plan).toMatchObject({ pulse: { action: 'none' }, problems: [] });
    pulse.connections = [saved(own), { ...tied, id: 'truenas-2' }];
    expect((await readPlan()).plan).toMatchObject({ pulse: { action: 'none' }, problems: [] });
    pulse.connections = [saved(own)];
    expect((await readPlan()).plan.problems).toEqual([expect.stringContaining('502')]);
  });

  it('stays the approved one when another one of this system comes first, and is replaced beside it', async () => {
    addPulseKey();
    trueNas.handlers['system.general.config'] = () => ({ ui_httpsport: 443 });
    const own = Object.assign(saved({ id: 'truenas-1', name: 'aye', host: address, port: trueNas.port }), {
      enabled: false,
    });
    const later = Object.assign(saved({ id: 'truenas-2', name: 'bee', host: '100.64.0.7' }), { enabled: false });
    addAddress(machineId, '100.64.0.7');
    pulse.connections = [own, later];
    const { jobId } = await readPlan();
    const setupId = jobIdOf(approve(jobId, true));
    pulse.connections = [later, own];
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded' });
    expect(pulse.connections.map(({ name, apiKey }) => [name, apiKey === '8-old'])).toEqual([
      ['bee', true],
      ['aye', false],
    ]);
  });

  it('that Fleet recognised can be chosen beside one in doubt', async () => {
    addPulseKey();
    const own = Object.assign(saved({ id: 'truenas-2', name: 'first', host: address, port: trueNas.port }), {
      enabled: false,
    });
    pulse.connections = [saved({}), own];
    const { jobId, plan } = await readPlan();
    expect(approve(jobId, true)).toMatchObject({ ok: false });
    expect(listTrueNasChanges(decideConnection(plan, 'truenas-2'), { withoutTailscale: true })[0]).toContain(
      'this may be "basalt"',
    );
    const setupId = jobIdOf(approve(jobId, true, 'truenas-2'));
    await work();
    expect(show(setupId)).toMatchObject({ state: 'succeeded' });
    expect(pulse.connections[0]).toMatchObject({ name: 'basalt', apiKey: '8-old' });
  });

  it('of another system cannot stop the setup when Pulse fails to test it', async () => {
    addPulseKey();
    const own = saved({ id: 'truenas-2', host: address, port: trueNas.port });
    pulse.connections = [saved({}), own];
    pulse.failingTests = ['truenas-1'];
    expect((await readPlan()).plan).toMatchObject({ pulse: { action: 'none' }, problems: [] });
    pulse.connections = [saved({})];
    expect((await readPlan()).plan).toMatchObject({ unsure: [{ state: 'unknown' }], problems: [] });
  });

  it('that the owner chose is named in the changes', async () => {
    addPulseKey();
    const plan = decideConnection(await planWith({}), 'truenas-1');
    expect(listTrueNasChanges(plan, { withoutTailscale: true }).at(-1)).toContain(
      'which you identified as this system',
    );
  });

  it('of another user keeps no key, and one without a key in TrueNAS leaves the choice', async () => {
    addPulseKey();
    expect(await planWith({ username: 'other' })).toMatchObject({
      unsure: [],
      notes: [expect.stringContaining('basalt')],
    });
    system.apiKeys = system.apiKeys.filter(({ name }) => name !== 'fleet-pulse');
    pulse.connections = [saved({})];
    const { jobId, plan } = await readPlan();
    expect(plan.unsure).toHaveLength(1);
    jobIdOf(approve(jobId, true));
    await work();
    expect(pulse.connections).toHaveLength(2);
  });
});

it('says so when the copy of the key could not be erased', async () => {
  const jobId = jobIdOf(preview());
  const directory = queuedLoginsDirectoryIn(dataDirectory);
  chmodSync(directory, 0o500);
  onTestFinished(() => chmodSync(directory, 0o700));
  await work();
  expect(show(jobId).temporaryKey?.text).toContain('has not been able to erase its own encrypted copy yet');
  expect(readTrueNasLook(database, jobId, settings)).toMatchObject({
    temporaryKey: expect.stringContaining('has not been able to erase its own encrypted copy yet'),
  });
  // A folder that cannot be read proves nothing.
  chmodSync(directory, 0o000);
  expect(show(jobId).temporaryKey?.text).toContain('has not been able to erase its own encrypted copy yet');
  chmodSync(directory, 0o700);
  cleanUp(database, settings);
  expect(show(jobId).temporaryKey?.text).toContain('Fleet has erased its copy');
});

it('hides a Tailscale key that nothing but the job knows, and a password in an error of the clean-up', async () => {
  trueNas.handlers['app.create'] = () => {
    throw new Error(`refused x${exampleAuthKey}`);
  };
  expect((await setUp()).notes).toContain('refused x[hidden]');
  pulse.canLogIn = () => {
    trueNas.handlers['api_key.query'] = () => {
      throw new Error('password=hunter22');
    };
    return false;
  };
  await setUp(true);
  expect(output.join('')).toContain('could not be deleted again');
  expect(output.join('')).not.toContain('hunter22');
});

it('keeps the role and the address of the machine while a job for it waits', async () => {
  const problem = expect.stringContaining('A job for this machine is waiting or running');
  const { jobId } = await readPlan();
  approve(jobId);
  const { id: addressId } = database.select().from(machineAddress).get() ?? { id: '' };
  expect(removeAddress(database, addressId, actor)).toEqual({ ok: false, problem });
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const { primaryRoleId } = machines.addMachine({ name: 'basalt', lifecycle: 'active' });
  const change = { machineId, primaryRoleId, locationId: target?.locationId ?? '', newIdentifier: null };
  const seenUpdatedAt = target?.updatedAt.getTime() ?? 0;
  expect(assignMachine(database, { ...change, seenUpdatedAt }, actor)).toEqual({ ok: false, problem });
  // The way through a home gateway depends on the location.
  const { id: locationId } = database
    .insert(location)
    .values({ unlocode: 'US CHI', country: 'US', code: 'chi', city: 'Chicago', inUse: true })
    .returning()
    .get();
  const move = { ...change, primaryRoleId: machines.trueNas.id, locationId };
  expect(assignMachine(database, { ...move, seenUpdatedAt }, actor)).toEqual({ ok: false, problem });
});

describe('the logs of TrueNAS', () => {
  let copper: FakeLogServer;
  let zinc: FakeLogServer;
  const names = ['copper', 'zinc'] as const;
  const placeOf = ({ address: host }: FakeLogServer) => ({
    host: `${host}:5514`,
    transport: 'TCP',
    tls_certificate: null,
  });
  const own = { host: 'logs.example.dev:1514', transport: 'TLS', tls_certificate: 3 };
  const updates = () => system.changes.filter(({ method }) => method === 'system.advanced.update');
  const logChanges = async () =>
    listTrueNasChanges((await readPlan()).plan, { withoutTailscale: false }).filter((text) => text.includes('logs'));

  beforeEach(async () => {
    [copper, zinc] = [await startFakeLogServer('127.0.0.2'), await startFakeLogServer('127.0.0.3')];
    onTestFinished(async () => {
      await Promise.all([copper.stop(), zinc.stop()]);
    });
    system.logServers = [copper, zinc];
    logServerAccess.save(settings, { readToken: logReadToken, writeToken: 'd'.repeat(64) });
    addLogServers(copper, zinc);
  });
  const addLogServers = (...list: FakeLogServer[]) =>
    list.forEach(({ address: host, port }, index) => {
      const { id } = machines.addMachine({ name: names[index] ?? '', lifecycle: 'active' });
      database.transaction((transaction) => saveLogServer(transaction, { machineId: id, address: host, port }));
    });

  it('go to both servers over TCP with the audit logs, after the owner saw it', async () => {
    expect(await logChanges()).toEqual([
      'In TrueNAS: sends its logs to copper (127.0.0.2:5514) and zinc (127.0.0.3:5514) over TCP',
      'In TrueNAS: also sends its audit logs, such as logins and changes',
    ]);
    expect(updates()).toEqual([]);
    const done = await setUp();
    expect(done).toMatchObject({
      state: 'succeeded',
      states: { truenas_logs: 'succeeded' },
      temporaryKey: { isGone: true },
    });
    expect(done.notes).toContain('A line from TrueNAS arrived on copper and zinc');
    expect(system.syslog).toEqual({ syslogservers: [placeOf(copper), placeOf(zinc)], syslog_audit: true });
    // Nothing else of these settings is sent.
    expect(updates().map(({ sent }) => Object.keys(sent as object))).toEqual([['syslogservers', 'syslog_audit']]);
    expectNoSecret();
  });

  it('change nothing the second time, and are looked for again', async () => {
    system.syslog = { syslogservers: [placeOf(zinc), placeOf(copper)], syslog_audit: true };
    expect(await logChanges()).toEqual([]);
    expect((await setUp()).notes).toContain('A line from TrueNAS arrived on copper and zinc');
    expect(updates()).toEqual([]);
  });

  it('never take the place of a server of the owner, and keep all of it', async () => {
    system.syslog.syslogservers = [own];
    const { plan } = await readPlan();
    expect(plan.logs).toMatchObject({ others: [own.host], problem: expect.stringContaining('no room for zinc') });
    expect(await logChanges()).toEqual([
      'In TrueNAS: sends its logs to copper (127.0.0.2:5514) over TCP. It continues sending to logs.example.dev:1514',
      'In TrueNAS: also sends its audit logs, such as logins and changes, which then also reach logs.example.dev:1514',
    ]);
    const done = await setUp();
    expect(system.syslog.syslogservers).toEqual([own, placeOf(copper)]);
    expect(done.notes).toContain('A line from TrueNAS arrived on copper. TrueNAS has no room for zinc');
  });

  it.each<[string, () => void, string]>([
    [
      'both places are taken',
      () => (system.syslog.syslogservers = [own, { ...own, host: '192.0.2.9' }]),
      'no room for copper',
    ],
    [
      'the version is too old',
      () => {
        trueNas.handlers['system.advanced.config'] = () => ({ syslogserver: '', syslog_audit: false });
      },
      'older than 25.10',
    ],
    [
      'the owner chose UDP for both',
      () => {
        system.syslog.syslogservers = [copper, zinc].map((one) => ({ ...placeOf(one), transport: 'UDP' }));
      },
      'sends to copper over UDP',
    ],
  ])('are left out with a reason when %s, and the rest is done', async (_, prepare, problem) => {
    prepare();
    const before = structuredClone(system.syslog);
    expect(await logChanges()).toEqual([]);
    const done = await setUp();
    expect(done).toMatchObject({
      state: 'succeeded',
      states: { truenas_logs: 'skipped' },
      temporaryKey: { isGone: true },
    });
    expect(done.notes).toContain(problem);
    expect(system.syslog).toEqual(before);
    expect(updates()).toEqual([]);
  });

  it('are left out without the app, because the log servers are only on the tailnet', async () => {
    const { plan } = await readPlan();
    const choice = { withoutTailscale: true };
    expect(listTrueNasChanges(plan, choice).join()).not.toContain('logs');
    expect(findTrueNasLogsProblem(plan, choice)).toContain('only through the Tailscale app');
    expect(await setUp(true)).toMatchObject({ state: 'succeeded', states: { truenas_logs: 'skipped' } });
    expect(updates()).toEqual([]);
  });

  it('stop the job when a server of the owner takes the place after the approval', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    const create = trueNas.handlers['api_key.create'];
    trueNas.handlers['api_key.create'] = (parameters, username) => {
      system.syslog.syslogservers = [own];
      return create?.(parameters, username);
    };
    await work();
    expect(show(jobId)).toMatchObject({ state: 'failed', states: { truenas_logs: 'failed' } });
    expect(show(jobId).notes).toContain('Something has changed since you approved');
    expect(system.syslog.syslogservers).toEqual([own]);
  });

  it('do not keep the temporary key alive when nothing arrives', async () => {
    system.logServers = [copper];
    const one = await setUp();
    expect(one).toMatchObject({ state: 'succeeded', temporaryKey: { isGone: true } });
    expect(one.notes).toContain('Nothing arrived on zinc yet');
    expect(one.notes).toContain('port 5514');
  });

  it.each([
    ['not JSON', 'TrueNAS is set to send its logs to copper and zinc. Fleet could not check on copper. The log server'],
    [`{"_time":"${'x'.repeat(2 * 1024 * 1024)}`, 'Nothing arrived on copper yet'],
  ])('are not taken as arrived from a server that answers %.10s', async (answer, note) => {
    copper.answer = answer;
    expect((await setUp()).notes).toContain(note);
  });

  it('are not called arrived when Fleet cannot ask the servers', async () => {
    logServerAccess.remove(settings);
    const done = await setUp();
    expect(done).toMatchObject({ state: 'succeeded' });
    expect(done.notes).toContain('did not check for a line');
  });

  it('turn on only the audit logs when the servers are there, in other letters or by name', async () => {
    const [first] = readLogServers(database) ?? [];
    database
      .update(machine)
      .set({ tailnetName: 'copper.example.ts.net' })
      .where(eq(machine.id, first?.machineId ?? ''))
      .run();
    const byName = { ...placeOf(copper), host: ' Copper.Example.ts.net:5514' };
    system.syslog = { syslogservers: [byName, placeOf(zinc)], syslog_audit: false };
    system.logServers = [zinc];
    expect(await logChanges()).toEqual(['In TrueNAS: also sends its audit logs, such as logins and changes']);
    expect((await setUp()).notes).toContain('Nothing arrived on copper yet');
    expect(updates().map(({ sent }) => sent)).toEqual([{ syslog_audit: true }]);
    expect(system.syslog).toEqual({ syslogservers: [byName, placeOf(zinc)], syslog_audit: true });
  });

  it('show names of the owner without control characters, and say which take the places', async () => {
    system.syslog.syslogservers = [own, { ...own, host: '192.0.2.9\u202e\n:514' }];
    const { logs } = (await readPlan()).plan;
    expect(logs.others).toEqual([own.host, expect.not.stringMatching(/[\n\u202e]/)]);
    expect(logs.problem).toContain(`any that were set before: ${own.host} and 192.0.2.9`);
  });

  it('do not stop the rest when TrueNAS describes them in an unknown way', async () => {
    trueNas.handlers['system.advanced.config'] = () => ({ syslogservers: [{ host: 7 }] });
    const done = await setUp();
    expect(done).toMatchObject({
      state: 'succeeded',
      states: { truenas_logs: 'skipped' },
      temporaryKey: { isGone: true },
    });
    expect(done.notes).toContain('a response that Fleet does not recognize');
  });

  it.each<[string, () => void]>([
    [
      'refuses the logins for the proof',
      () => {
        trueNas.handlers['auth.sessions'] = () => {
          throw new Error('[EBUSY] Rate Limit Exceeded');
        };
      },
    ],
    ['gives no session', () => (trueNas.handlers['auth.sessions'] = () => [])],
  ])('do not keep the temporary key alive when TrueNAS %s', async (_, prepare) => {
    prepare();
    const done = await setUp();
    expect(done).toMatchObject({ state: 'succeeded', temporaryKey: { isGone: true } });
    expect(done.notes).toContain('Fleet could not check whether a line arrived. auth.sessions');
  });

  it('say that TrueNAS can be changed when its answer is lost', async () => {
    const update = trueNas.handlers['system.advanced.update'];
    trueNas.handlers['system.advanced.update'] = (parameters, username) => {
      update?.(parameters, username);
      trueNas.disconnect();
    };
    const done = await setUp();
    expect(done).toMatchObject({ state: 'failed', temporaryKey: { isGone: false } });
    expect(done.notes).toContain('may already have the log servers');
  });

  it('stop at once when the worker stops while Fleet waits for a line', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    const stopping = new AbortController();
    trueNas.handlers['auth.sessions'] = () => {
      stopping.abort();
      return [];
    };
    await work(stopping.signal);
    expect(show(jobId)).toMatchObject({ state: 'interrupted', temporaryKey: { isGone: false } });
    expect(trueNas.calls.filter((method) => method === 'auth.sessions')).toHaveLength(1);
    expectNoSecret();
  });

  it('stay left out when the app was repaired after the owner went on without it', async () => {
    system.pool = null;
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId, true));
    system.pool = 'tank';
    await work();
    expect(show(jobId)).toMatchObject({ state: 'succeeded', states: { truenas_logs: 'skipped' } });
    expect(updates()).toEqual([]);
  });

  it('say after a stop of the worker where to see the log servers', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    const stopping = new AbortController();
    const update = trueNas.handlers['system.advanced.update'];
    trueNas.handlers['system.advanced.update'] = (parameters, username) => {
      stopping.abort();
      return update?.(parameters, username);
    };
    await work(stopping.signal);
    expect(show(jobId)).toMatchObject({ state: 'interrupted', temporaryKey: { isGone: false } });
    expect(show(jobId).log).toContain('shows the log servers under');
    expectNoSecret();
  });
});

describe('a setup that is cut off', () => {
  /** Runs `act` while the worker is in the middle of a method of TrueNAS, which it answers nevertheless. */
  const during = (method: string, act: () => void) => {
    const handle = trueNas.handlers[method];
    trueNas.handlers[method] = (parameters, username) => {
      act();
      return handle?.(parameters, username);
    };
  };

  it('is cancelled before it begins, and forgets the key', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    expect(listSealed()).toEqual([expect.stringContaining(jobId)]);
    expect(cancelJob(database, jobId, options())).toEqual({ ok: true });
    expect(show(jobId)).toMatchObject({
      state: 'cancelled',
      temporaryKey: { isGone: false, text: expect.stringContaining('did not delete it') },
    });
    expect(system.changes).toEqual([]);
    expectNoSecret();
  });

  it('takes the key for Pulse back when the owner cancels, although the file of the temporary key is gone', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    pulse.canLogIn = () => {
      cancelJob(database, jobId, options());
      return false;
    };
    await work();
    expect(show(jobId)).toMatchObject({ state: 'cancelled', temporaryKey: { isGone: false } });
    expect(keyNames()).toEqual(['fleet-setup']);
    expectNoSecret();
  });

  it.each<[string, string]>([
    ['user.create', 'still exists on TrueNAS'],
    ['api_key.delete', 'does not know whether it did'],
  ])('says after a stop of the worker in %s what is true about the key', async (method, text) => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    const stopping = new AbortController();
    during(method, () => stopping.abort());
    await work(stopping.signal);
    expect(show(jobId)).toMatchObject({ state: 'interrupted', canRunAgain: false });
    expect(show(jobId).notes).not.toContain('Run it again');
    expect(show(jobId).temporaryKey?.text).toContain(text);
    expectNoSecret();
  });

  it('is ended and forgotten by the next worker when the last one was killed', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId));
    claimJob(database, jobTypes);
    expect(listSealed()).toEqual([expect.stringContaining(jobId)]);
    cleanUp(database, settings);
    expect(show(jobId)).toMatchObject({ state: 'interrupted', temporaryKey: { isGone: false } });
    expectNoSecret();
  });

  it('says that a key for Pulse can be left when the worker was stopped there', async () => {
    const { jobId: previewJobId } = await readPlan();
    const jobId = jobIdOf(approve(previewJobId, true));
    const stopping = new AbortController();
    during('api_key.create', () => stopping.abort());
    await work(stopping.signal);
    expect(show(jobId).log).toContain('no copy of that key exists');
    expect(keyNames()).toEqual(['fleet-setup']);
    expectNoSecret();
  });

  it('never runs again without a new look and the key', async () => {
    pulse.canLogIn = () => false;
    const { id } = await setUp();
    expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: true }, { actor, settings })).toEqual({
      ok: false,
      problem: "Start again on the machine's TrueNAS tab, with a new check and the temporary key",
    });
  });
});

it('is the only job that changes a TrueNAS system', () => {
  const ofTrueNas = jobTypes.filter(isTrueNasJob);
  expect(ofTrueNas).toEqual(['look_at_truenas', trueNasSetupJob]);
  // The last step is the one that deletes the temporary key.
  expect(jobStepKeys[trueNasSetupJob].at(-1)).toBe(
    'truenas_temporary_key' satisfies (typeof jobStepKeys)[JobType][number],
  );
});
