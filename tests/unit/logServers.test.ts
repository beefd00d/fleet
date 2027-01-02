import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import {
  job,
  machine,
  machineAddress,
  machineRole,
  notification,
  role,
  snapshot,
} from '../../src/server/database/schema';
import { runJobAgain, startLogJob } from '../../src/server/jobs/changeJobs';
import { describeLogDelivery } from '../../src/server/logServers/describeLogDelivery';
import { logServerAccess, readLogServers, saveLogServer } from '../../src/server/logServers/logServers';
import { describeSpace, readLogSpaceState, saveLogSpace } from '../../src/server/logServers/logSpace';
import { readLogDelivery } from '../../src/server/logServers/readLogDelivery';
import { startSendingFromAll } from '../../src/server/logServers/startSending';
import { saveAccess } from '../../src/server/ssh/access';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import type { JobType } from '../../src/shared';
import type { JobContext } from '../../src/worker/jobContext';
import { deployLogServer } from '../../src/worker/logServers/deployLogServer';
import { readLogSpace, readUsage } from '../../src/worker/logServers/readLogSpace';
import { sendLogs } from '../../src/worker/logServers/sendLogs';
import { testLogServers } from '../../src/worker/logServers/testLogServers';
import { expectReadableEntries } from '../readableEntries';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const fakes = vi.hoisted(() => ({
  runAsRoot: vi.fn(),
  runPlaybook: vi.fn(),
  /** Milliseconds that the jobs have waited. */
  waited: 0,
}));
vi.mock('node:timers/promises', () => ({
  setTimeout: (milliseconds: number) => {
    fakes.waited += milliseconds;
    return Promise.resolve();
  },
}));
vi.mock(import('../../src/worker/setUpMachine/login'), async (importOriginal) => ({
  ...(await importOriginal()),
  openWayIn: () => ({ access: {}, files: {}, sudoPassword: null }) as never,
  runAsRoot: fakes.runAsRoot,
}));
vi.mock(import('../../src/worker/setUpMachine/variables'), async (importOriginal) => ({
  ...(await importOriginal()),
  readVariables: () => ({}),
}));
vi.mock(import('../../src/worker/ansible'), async (importOriginal) => ({
  ...(await importOriginal()),
  runPlaybook: fakes.runPlaybook,
}));

const options = {
  actor: 'owner@example.dev',
  get settings() {
    return settings;
  },
};
const [readToken, writeToken] = ['a'.repeat(64), 'b'.repeat(64)];
const [firstAddress, secondAddress] = ['100.64.0.7', '100.64.0.8'];
const day = 86_400_000;
const mebibyte = 1024 ** 2;

/** Stands in for a log server with its gateway. What does not arrive waits on the machine, as with vlagent. */
class FakeLogServer {
  lines: string[] = [];
  waiting: string[] = [];
  awayUntil = 0;
  isLosing = false;
  acceptsAnyToken = false;
  openPath: string | null = null;
  metrics = '';
  isAway = () => fakes.waited < this.awayUntil;
  receive(text: string) {
    if (this.isAway() && !this.isLosing) this.waiting.push(text);
    else if (!this.isAway()) this.lines.push(text);
  }
  catchUp() {
    if (this.isAway()) return;
    this.lines.push(...this.waiting);
    this.waiting = [];
  }
}

let database: Database;
let settings: WorkerSettings;
let servers: Record<string, FakeLogServer>;
let output: string[];
let secrets: Set<string>;
let machines: ReturnType<typeof prepareMachines>;
let first: string;
let second: string;
let sender: string;

const addOnTailnet = (name: string, address: string, values: Partial<typeof machine.$inferInsert> = {}) => {
  const { id } = machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage', ...values });
  const now = new Date();
  const base = { family: 'ipv4' as const, scope: 'tailnet' as const, source: 'detected' as const };
  database
    .insert(machineAddress)
    .values({ machineId: id, address, ...base, isPrimary: true, firstSeenAt: now, lastSeenAt: now })
    .run();
  saveAccess(
    database,
    { machineId: id, host: address, port: 5822, username: 'alex' },
    { method: 'fleet_key', status: 'working', hostKey: `ssh-ed25519 ${'A'.repeat(68)}` },
  );
  return id;
};
const serverAt = (address: string) => {
  const server = servers[address];
  if (!server) throw new Error(address);
  return server;
};
const serverOf = (machineId: string, address: string) => ({ machineId, address, port: 9427 });
const addServers = (...list: [string, string][]) =>
  database.transaction((transaction) =>
    list.forEach(([id, address]) => saveLogServer(transaction, serverOf(id, address))),
  );

function answerAsGateway(url: URL, init: RequestInit = {}): Response {
  const server = servers[url.hostname];
  if (!server || url.port !== '9427' || server.isAway()) throw new TypeError('fetch failed');
  server.catchUp();
  if (server.openPath === `${url.pathname}${url.search}`) return new Response('');
  const token = new Headers(init.headers).get('Authorization')?.replace('Bearer ', '');
  const may = (wanted: string) => server.acceptsAnyToken || token === wanted;
  if (url.pathname === '/insert/native') return new Response('', { status: may(saved().writeToken) ? 200 : 401 });
  if (!may(saved().readToken)) return new Response('', { status: 401 });
  if (url.pathname === '/store/metrics') return new Response(server.metrics);
  const query = new URLSearchParams(init.body as URLSearchParams).get('query') ?? '';
  const text = /^_msg:("(?:[^"\\]|\\.)*")/.exec(query)?.[1];
  const wanted = text ? (JSON.parse(text) as string) : '';
  const rows = server.lines.filter((line) => line.includes(wanted));
  return new Response(rows.map((_msg) => `${JSON.stringify({ _msg })}\n`).join(''));
}
function saved() {
  const access = logServerAccess.read(settings);
  if (access.state !== 'set') throw new Error('no tokens');
  return access.access;
}

/** The machine that a script runs on. */
function runScript(script: string) {
  const write = (line: string) => Object.values(servers).forEach((server) => server.receive(line));
  const one = /^printf '%s\\n' '(.*)' \| systemd-cat/.exec(script)?.[1];
  if (one) write(one);
  const [, from, until, mark] = /\$\(seq (\d+) (\d+)\); do echo "(.*) line \$number"/.exec(script) ?? [];
  for (let number = Number(from); number <= Number(until); number += 1) write(`${mark} line ${number}`);
  if (script.includes('systemd-run')) serverAt(firstAddress).awayUntil = fakes.waited + 180_000;
  if (script.startsWith('systemctl stop fleet-log-test')) serverAt(firstAddress).awayUntil = 0;
  return { code: 0, output: '', problems: '' };
}

const contextOf = (type: JobType, machineId: string): JobContext => ({
  database,
  settings,
  job: { id: 'job', type, machineId, parameters: {} } as never,
  signal: new AbortController().signal,
  directory: createTemporaryDirectory(),
  startedAt: new Date(),
  isLookingAgain: false,
  log: (text) => void output.push(text),
  protectSecret: (secret) => void secrets.add(secret),
  secrets,
});

beforeEach(async () => {
  fakes.waited = 0;
  fakes.runAsRoot
    .mockReset()
    .mockImplementation((_context, _wayIn, { script }: { script: string }) => Promise.resolve(runScript(script)));
  fakes.runPlaybook.mockReset().mockResolvedValue({ skipNote: null });
  output = [];
  secrets = new Set();
  servers = { [firstAddress]: new FakeLogServer(), [secondAddress]: new FakeLogServer() };
  vi.stubGlobal('fetch', (address: string, init?: RequestInit) => {
    const url = new URL(address);
    return new Promise((resolve) => resolve(answerAsGateway(url, init)));
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: 'alex',
  });
  database = await createDatabase();
  machines = prepareMachines(database);
  const logs = database.insert(role).values({ name: 'Logging', code: 'log', color: 'cyan' }).returning().get();
  first = addOnTailnet('copper', firstAddress, { primaryRoleId: logs.id });
  second = addOnTailnet('basalt', secondAddress, { primaryRoleId: logs.id });
  sender = addOnTailnet('atlas', '100.64.0.9');
  logServerAccess.save(settings, { readToken, writeToken });
});

describe('which machine can do what', () => {
  const problemOf = (type: 'send_logs' | 'deploy_log_server' | 'test_log_servers', id: string) => {
    const result = startLogJob(database, type, id, options);
    return result.ok ? null : result.problem;
  };
  const queued = () => database.select({ type: job.type, machineId: job.machineId }).from(job).all();

  it('refuses the central machine, a storage machine and one without the role', () => {
    const central = addOnTailnet('fleet', '100.64.0.10', { isCentral: true });
    for (const type of ['send_logs', 'deploy_log_server', 'test_log_servers'] as const) {
      expect(problemOf(type, central)).toMatch(/never changes the Fleet host/);
    }
    expect(problemOf('deploy_log_server', sender)).toMatch(/role Logging first/);
    const storage = database.insert(role).values({ name: 'Storage', code: 'sto', color: 'gold' }).returning().get();
    database.insert(machineRole).values({ machineId: first, roleId: storage.id }).run();
    expect(problemOf('deploy_log_server', first)).toMatch(/never go to a storage machine/);
    expect(queued()).toEqual([]);
  });

  it('refuses a third log server, and two installations at the same time', () => {
    expect(problemOf('deploy_log_server', first)).toBeNull();
    expect(problemOf('deploy_log_server', second)).toMatch(/is being installed/);
    addServers([second, secondAddress], [sender, '100.64.0.9']);
    database.delete(job).run();
    expect(problemOf('deploy_log_server', first)).toMatch(/2 log servers already/);
  });

  it('makes new tokens only after the old ones were deleted', () => {
    addServers([first, firstAddress]);
    settings = { ...settings, FLEET_SECRET_KEY: 'c3'.repeat(32) };
    expect(problemOf('deploy_log_server', second)).toMatch(/cannot be decrypted/);
    expect(problemOf('send_logs', sender)).toMatch(/cannot be decrypted/);
    logServerAccess.remove(settings);
    expect(problemOf('deploy_log_server', second)).toBeNull();
  });

  it('tests only with two log servers, and only one at a time', () => {
    addServers([first, firstAddress]);
    expect(problemOf('test_log_servers', first)).toMatch(/second log server first/);
    addServers([second, secondAddress]);
    expect(problemOf('test_log_servers', sender)).toMatch(/not a log server/);
    expect(problemOf('test_log_servers', first)).toBeNull();
    expect(problemOf('test_log_servers', second)).toMatch(/Only one may be down/);
    expect(problemOf('deploy_log_server', second)).toMatch(/Only one may be down/);
  });

  it('starts one job for each machine, and says which refused', () => {
    addServers([first, firstAddress]);
    addOnTailnet('fleet', '100.64.0.10', { isCentral: true });
    machines.addMachine({ name: 'marble', lifecycle: 'active', manageLevel: 'manage' });
    const result = startSendingFromAll(database, options);
    expect(result).toMatchObject({
      ok: true,
      started: 3,
      refused: [{ name: 'marble', problem: expect.stringMatching(/tailnet/) }],
    });
    expect(
      queued()
        .map(({ machineId }) => machineId)
        .sort((one, other) => String(one).localeCompare(String(other))),
    ).toEqual([first, second, sender].sort());
    expect(startSendingFromAll(database, options)).toMatchObject({ ok: false });
  });

  it('is asked again when an old job is run again', () => {
    addServers([first, firstAddress], [second, secondAddress]);
    const result = startLogJob(database, 'test_log_servers', first, options);
    if (!result.ok) throw new Error(result.problem);
    database.update(job).set({ status: 'failed', finishedAt: new Date() }).run();
    database.update(machine).set({ lifecycle: 'retired' }).where(eq(machine.id, first)).run();
    expect(runJobAgain(database, { jobId: result.jobId, login: null, tryAnyway: true }, options)).toMatchObject({
      ok: false,
    });
  });
});

describe('the installation of a log server', () => {
  const deploy = (machineId: string) => deployLogServer(contextOf('deploy_log_server', machineId));
  const scripts = () => fakes.runAsRoot.mock.calls.map(([, , { script }]) => script as string);

  it('proves the tokens before any machine is told about it', async () => {
    expect(await deploy(first)).toMatchObject({ status: 'succeeded' });
    expect(readLogServers(database)).toEqual([serverOf(first, firstAddress)]);
    serverAt(secondAddress).acceptsAnyToken = true;
    await expect(deploy(second)).rejects.toThrow(/may only read/);
    expect(readLogServers(database)).toEqual([serverOf(first, firstAddress)]);
  });

  it.each(['/metrics', '/flags', '/debug/pprof/heap', '/-/reload', '/health'])(
    'refuses a log server that answers %s without a token',
    async (path) => {
      serverAt(firstAddress).openPath = path;
      await expect(deploy(first)).rejects.toThrow(`responds at ${path} without a token`);
      expect(readLogServers(database)).toEqual([]);
    },
  );

  it('runs the role with a file of the tokens, and removes that file', async () => {
    await deploy(first);
    const [, given] = fakes.runPlaybook.mock.calls[0] as [unknown, object];
    expect(given).toMatchObject({
      playbook: 'machine.yml',
      tags: ['log_server'],
      variables: { fleet_log_server_token_file: '/run/fleet/log-server-tokens' },
    });
    expect(scripts()).toHaveLength(2);
    expect(scripts()[0]).toContain(`\nread ${readToken}\nwrite ${writeToken}\n`);
    expect(scripts()[1]).toBe('rm -f /run/fleet/log-server-tokens\n');
    for (const token of [readToken, writeToken]) {
      expect(JSON.stringify(given)).not.toContain(token);
      expect(output.join('\n')).not.toContain(token);
      expect(secrets.has(token)).toBe(true);
    }
  });

  it('removes the file also when the role fails or is skipped', async () => {
    fakes.runPlaybook.mockRejectedValueOnce(new Error('failed'));
    await expect(deploy(first)).rejects.toThrow('failed');
    fakes.runPlaybook.mockResolvedValueOnce({ skipNote: 'Skipped' });
    await expect(deploy(first)).rejects.toThrow('Skipped');
    expect(scripts().filter((script) => script.startsWith('rm -f'))).toHaveLength(2);
    expect(readLogServers(database)).toEqual([]);
  });

  it('removes the file also when the connection breaks while it is written', async () => {
    fakes.runAsRoot.mockRejectedValueOnce(new Error('broken'));
    await expect(deploy(first)).rejects.toThrow('broken');
    expect(scripts().at(-1)).toBe('rm -f /run/fleet/log-server-tokens\n');
  });

  it('says to set up the second one first, and then to send from all', async () => {
    expect(await deploy(first)).toMatchObject({
      note: expect.stringMatching(/second log server.*after that/) as string,
    });
    for (const id of [second, first]) {
      expect(await deploy(id)).toMatchObject({
        note: expect.stringMatching(/^Ready\. Now use "Send from all/) as string,
      });
    }
  });

  it('makes the tokens for the first one', async () => {
    logServerAccess.remove(settings);
    await deploy(first);
    expect(saved().readToken).toMatch(/^[0-9a-f]{64}$/);
    expect(saved().writeToken).not.toBe(saved().readToken);
  });
});

describe('the sending of logs', () => {
  const send = (type: JobType = 'send_logs') => sendLogs(contextOf(type, sender));
  const both = () => addServers([first, firstAddress], [second, secondAddress]);

  it('is skipped without a log server, and changes nothing', async () => {
    expect(await send()).toMatchObject({ status: 'skipped' });
    expect(fakes.runAsRoot).not.toHaveBeenCalled();
  });

  it('proves that a line arrives on both, and keeps the token out of the arguments of the roles', async () => {
    both();
    expect(await send()).toMatchObject({ status: 'succeeded' });
    const [, given] = fakes.runPlaybook.mock.calls[0] as [
      unknown,
      { playbook: string; tags: string[]; variables: object },
    ];
    expect(given).toMatchObject({
      playbook: 'machine.yml',
      tags: ['logs'],
      variables: { fleet_log_servers: [`http://${firstAddress}:9427`, `http://${secondAddress}:9427`] },
    });
    expect(JSON.stringify(given)).not.toContain(writeToken);
    expect(fakes.runAsRoot).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      script: 'rm -f /run/fleet/log-write-token\n',
    });
    expect(secrets.has(writeToken)).toBe(true);
  });

  it('says which log server is behind, and fails when no line arrives', async () => {
    both();
    serverAt(secondAddress).awayUntil = Infinity;
    expect(await send()).toMatchObject({ status: 'succeeded', note: expect.stringContaining(secondAddress) });
    vi.mocked(fakes.runAsRoot).mockResolvedValue({ code: 0, output: '', problems: '' });
    await expect(send()).rejects.toThrow(/did not arrive/);
  });

  it('changes nothing when no log server answers, and lets a setup go on to close public SSH', async () => {
    both();
    for (const server of Object.values(servers)) server.awayUntil = Infinity;
    await expect(send()).rejects.toThrow(/nothing was changed/);
    expect(await send('set_up_machine')).toMatchObject({
      status: 'skipped',
      note: expect.stringMatching(/Send from all/),
    });
    expect(fakes.runPlaybook).not.toHaveBeenCalled();
  });

  it('uses the playbook of Proxmox nodes for them', async () => {
    both();
    const node = machines.addNode({ name: 'granite', lifecycle: 'active', manageLevel: 'manage' });
    database.update(machineAddress).set({ machineId: node.id }).where(eq(machineAddress.machineId, sender)).run();
    await sendLogs(contextOf('send_logs', node.id));
    expect(fakes.runPlaybook.mock.calls[0]?.[1]).toMatchObject({ playbook: 'proxmox.yml' });
  });
});

describe('the test of a log server', () => {
  const test = () => testLogServers(contextOf('test_log_servers', first));
  beforeEach(() => addServers([first, firstAddress], [second, secondAddress]));

  it('shows that no line is lost', async () => {
    expect(await test()).toMatchObject({ status: 'succeeded', note: expect.stringMatching(/No line was lost/) });
  });

  it('fails when a line is missing afterwards', async () => {
    serverAt(firstAddress).isLosing = true;
    await expect(test()).rejects.toThrow(/did not receive all lines/);
  });

  it('does not stop it while the other one is away', async () => {
    serverAt(secondAddress).awayUntil = Infinity;
    await expect(test()).rejects.toThrow(/must not stop/);
    expect(fakes.runAsRoot).not.toHaveBeenCalled();
  });

  it('starts it again when something goes wrong in the middle', async () => {
    serverAt(secondAddress).receive = () => undefined;
    await expect(test()).rejects.toThrow(/did not receive all lines while/);
    expect(serverAt(firstAddress).isAway()).toBe(false);
  });
});

describe('the space of the logs', () => {
  const metrics = (used: number, limit: number, readOnly = 0) =>
    [
      `vl_data_size_bytes{type="indexdb"} ${used / 4}`,
      `vl_data_size_bytes{type="storage"} ${(used * 3) / 4}`,
      `vl_max_disk_space_usage_bytes{path="/data"} ${limit}`,
      `vl_free_disk_space_bytes{path="/data"} ${limit}`,
      'vl_partitions{type="storage"} 7',
      `vl_storage_is_read_only{path="/data"} ${readOnly}`,
    ].join('\n');

  it('is read from every server, and a server that is away keeps what was known', async () => {
    addServers([first, firstAddress], [second, secondAddress]);
    for (const server of Object.values(servers)) server.metrics = metrics(700 * mebibyte, 35_000 * mebibyte);
    await readLogSpace(database, settings, new AbortController().signal, []);
    serverAt(secondAddress).awayUntil = Infinity;
    await expect(readLogSpace(database, settings, new AbortController().signal, [])).rejects.toThrow(secondAddress);
    expect(readLogSpaceState(database).servers.map(({ machineId, days }) => [machineId, days])).toEqual([
      [first, 7],
      [second, 7],
    ]);
  });

  it('is not guessed from an answer without the numbers', () => {
    expect(readUsage(first, 'vl_partitions 7')).toBeNull();
    expect(readUsage(first, metrics(-4, 10))).toBeNull();
    expect(readUsage(first, '<html>')).toBeNull();
  });

  it('is told once, a week after the second server', () => {
    const usage = readUsage(first, metrics(700 * mebibyte, 2000 * mebibyte));
    if (!usage) throw new Error('No usage');
    const start = Date.parse('2026-12-20T00:00:00Z');
    const save = (days: number) =>
      database.transaction((transaction) => saveLogSpace(transaction, [usage], new Date(start + days * day)));
    const told = () => database.select().from(notification).all().length;
    addServers([first, firstAddress]);
    save(0);
    save(20);
    expect(told()).toBe(0);
    addServers([second, secondAddress]);
    save(21);
    save(27);
    expect(told()).toBe(0);
    save(28);
    save(40);
    expect(told()).toBe(1);
    expectReadableEntries(database, [/space the logs need/]);
    expect(describeSpace(usage)).toMatch(/larger disks/);
    expect(describeSpace({ ...usage, limitBytes: 1e12 })).toMatch(/is enough/);
  });

  it('is told also when one of the servers does not respond that day', async () => {
    addServers([first, firstAddress], [second, secondAddress]);
    for (const server of Object.values(servers)) server.metrics = metrics(700 * mebibyte, 35_000 * mebibyte);
    database.transaction((transaction) => saveLogSpace(transaction, [], new Date(Date.now() - 7 * day)));
    expect(readLogSpaceState(database).reportedAt).toBeNull();
    serverAt(firstAddress).awayUntil = Infinity;
    await expect(readLogSpace(database, settings, new AbortController().signal, [])).rejects.toThrow(firstAddress);
    expect(readLogSpaceState(database).reportedAt).not.toBeNull();
    expect(database.select().from(notification).all()).toHaveLength(1);
  });
});

describe('what the page and the installer are told', () => {
  const saveAudit = (machineId: string, services: ReturnType<typeof delivery>) => {
    const payload = { schema_version: 1, sections: { services } };
    database.insert(snapshot).values({ machineId, integration: 'fleet_audit', payload, fetchedAt: new Date() }).run();
  };
  const delivery = (addresses: string[]) => ({
    vlagent: {
      status: 'known',
      value: { running: true, starts_at_boot: true, active_state: 'active', enabled_state: 'enabled' },
    },
    log_delivery: {
      status: 'known',
      value: {
        servers: addresses.map((address) => ({
          address: `http://${address}:9427`,
          waiting_bytes: 0,
          waiting_since: null,
          bytes_per_day: 512 * mebibyte,
          overflow_bytes: 0,
          overflow_at: null,
          refused_blocks: 0,
          refused_at: null,
        })),
        buffer_bytes: 1024 * mebibyte,
        looked_at: null,
        answered_at: null,
        uploaded_until: null,
        journal_gap_at: null,
        clock_ahead_seconds: null,
        clock_wrong_at: null,
        suppressed_lines: 0,
        suppressed_at: null,
        suppressed_from: null,
      },
    },
  });

  it('lists who sends where, and for how long an outage loses nothing', () => {
    addServers([first, firstAddress], [second, secondAddress]);
    saveAudit(first, delivery([secondAddress, firstAddress]));
    saveAudit(second, delivery([firstAddress]));
    const page = readLogDelivery(database, settings);
    expect(page.machines.map(({ name, sends }) => [name, sends])).toEqual([
      ['atlas', 'unknown'],
      ['basalt', 'other'],
      ['copper', 'yes'],
    ]);
    expect(page.coveredHours).toBe(48);
    expect(page.candidates).toEqual([]);
    expect(JSON.stringify(page)).not.toContain(writeToken);
  });

  it('names the machines for logs that are not set up yet', () => {
    const logs = database.select({ id: role.id }).from(role).where(eq(role.code, 'log')).get();
    const add = (name: string, values: Partial<typeof machine.$inferInsert> = {}) =>
      machines.addMachine({ name, lifecycle: 'draft', primaryRoleId: logs?.id, ...values }).id;
    const draft = add('marble');
    const recorded = add('onyx', { lifecycle: 'active', manageLevel: 'record' });
    add('gone', { lifecycle: 'retired' });
    machines.addMachine({ name: 'web', lifecycle: 'draft' });
    const page = readLogDelivery(database, settings);
    expect(page.notSetUp).toEqual([
      { id: draft, name: 'marble', canSetUp: true },
      { id: recorded, name: 'onyx', canSetUp: false },
    ]);
    expect(page.candidates.map(({ name }) => name)).toEqual(['basalt', 'copper']);
    expect(page.roleName).toBe('Logging');
  });

  it('gives the installer the addresses and only the token that may send', () => {
    expect(() => describeLogDelivery(database, settings)).toThrow(/no log server/);
    addServers([first, firstAddress]);
    expect(describeLogDelivery(database, settings)).toEqual([
      `server http://${firstAddress}:9427`,
      `token ${writeToken}`,
    ]);
  });
});
