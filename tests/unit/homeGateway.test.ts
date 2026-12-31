import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  location,
  machine,
  machineAddress,
  notification,
  snapshot,
  sshAccess,
  taskRequest,
} from '../../src/server/database/schema';
import { findRoute } from '../../src/server/home/homeGateway';
import { describeHomePorts, readHomePorts, readNetworkSnapshot } from '../../src/server/home/homeSnapshots';
import { startHostKeyReading } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readMachineChecks } from '../../src/server/checks/readChecks';
import { writeDailySummary } from '../../src/server/notifications/dailySummary';
import { readJob } from '../../src/server/jobs/readJobs';
import { readMonitoring } from '../../src/server/machines/monitoring';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { findWayIn, listAccess, readMachineAccess, saveAccess } from '../../src/server/ssh/access';
import { fingerprintOf } from '../../src/server/ssh/fingerprint';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import type { MachineRead, SshAccessStatus } from '../../src/shared';
import { checkHomePorts, parseHomeAddress } from '../../src/worker/home/checkHomePorts';
import { parseAnswers, readNetwork } from '../../src/worker/home/readNetwork';
import type { JobContext } from '../../src/worker/jobContext';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { askFromAnywhere } from '../../src/worker/lockdown/undoState';
import { auditAlone } from '../../src/worker/readMachine/auditAlone';
import { readMachine } from '../../src/worker/readMachine/readMachine';
import { quickCheck } from '../../src/worker/tasks/quickCheck';
import { runJob } from '../../src/worker/runJob';
import { sshOptions, writeKnownSshFiles, type PortAnswer } from '../../src/worker/ssh';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const ports = vi.hoisted(() => ({ probe: vi.fn<(host: string, port: number) => Promise<PortAnswer>>() }));
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => ({
  ...(await importOriginal()),
  probePort: ports.probe,
}));
// A gateway that does not answer is asked again for two minutes.
vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));

const actor = 'owner@example.dev';
const adminUser = 'alex';
const homeAddress = '192.168.1.20';
const publicAddress = '203.0.113.7';
const { signal } = new AbortController();
const keyOf = (letter: string) => `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${letter.repeat(43)}`;

/**
 * Stands in for ssh. A file `off-<address>` in its folder makes that machine silent. It keeps what it was given. A command for the gateway
 * runs here, with the programs of this folder.
 */
const programs = {
  ssh: `for last; do :; done
printf '%s\\n' "$*" >> "$here/ssh.log"
host=; forward=; known=; proxy=; before=
for argument; do
  case "$before" in -W) forward=$argument ;; --) host=$argument ;; esac
  case "$argument" in UserKnownHostsFile=*) known=\${known:-\${argument#*=}} ;; ProxyCommand=*) proxy=\${argument#*=} ;; esac
  before=$argument
done
if [ -n "$proxy" ]; then
  case "$(eval "$proxy" 2> /dev/null)" in SSH-*) ;; *) echo 'Connection closed by UNKNOWN port 65535' >&2; exit 255 ;; esac
fi
if [ -e "$here/changed-$host" ]; then echo 'Host key verification failed.' >&2; exit 255; fi
if [ -n "$forward" ]; then
  if [ -e "$here/off-$host" ]; then echo 'connect to host: Connection timed out' >&2; exit 255; fi
  target=\${forward#[}; target=\${target%%]*}
  if [ -e "$here/forbidden-$host" ]; then
    echo 'channel 0: open failed: administratively prohibited: open failed' >&2; exit 255
  fi
  if [ -e "$here/refused-$target" ]; then
    echo 'channel 0: open failed: connect failed: Connection refused' >&2; echo 'stdio forwarding failed' >&2; exit 255
  fi
  echo 'SSH-2.0-OpenSSH'; exit
fi
if [ -e "$here/off-$host" ]; then echo 'connect to host: Connection timed out' >&2; exit 255; fi
case "$*" in *accept-new*) echo "fleet ${keyOf('B')}" > "$known"; echo 'Permission denied (publickey).' >&2; exit 255 ;; esac
case "$last" in
  *netcheck*) line=$(head -n 1 "$here/addresses"); sed -i 1d "$here/addresses"; echo "{\\"GlobalV4\\":\\"$line\\"}" ;;
  *'sudo -S'*) cat > /dev/null; cat "$here/audit.json" ;;
  *bash*) PATH="$here:$PATH" sh -c "$last" ;;
esac`,
  ping: `for address; do :; done
if [ -e "$here/off-$address" ]; then exit 1; fi
echo 'rtt min/avg/max/mdev = 0.900/1.250/1.600/0.100 ms'`,
  timeout: `for port; do :; done
if [ "$port" = 443 ] && [ -e "$here/page" ]; then exit 0; fi
if [ -e "$here/refuses" ]; then
  # The language of the gateway decides about the words.
  if [ "$LC_ALL" = C ]; then echo 'Connection refused' >&2; else echo 'Verbindungsaufbau abgelehnt' >&2; fi
  exit 1
fi
exit 124`,
};

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machines: ReturnType<typeof prepareMachines>;
let gatewayId: string;
let serverId: string;

beforeEach(async () => {
  ports.probe.mockReset().mockResolvedValue('silent');
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
  fakes = createTemporaryDirectory();
  for (const [name, script] of Object.entries(programs)) {
    writeFileSync(join(fakes, name), `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
    chmodSync(join(fakes, name), 0o700);
  }
  writeFileSync(join(fakes, 'audit.json'), '{"schema_version":1,"sections":{}}');
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  const directory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: adminUser,
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
  });
  database = await createDatabase();
  addMissingSchedules(database);
  mkdirSync(join(directory, 'keys'), { mode: 0o700 });
  await makeMissingFleetKeys(database, settings);
  machines = prepareMachines(database);
  gatewayId = addGateway('harbor', '100.64.0.5', keyOf('A'));
  serverId = addAtHome('atlas').id;
});

type NewMachine = Partial<typeof machine.$inferInsert>;
const addAtHome = (name: string, values: NewMachine = {}) => {
  const added = machines.addMachine({ name, kind: 'dedicated', hosting: 'home', lifecycle: 'active', ...values });
  addAddress(added.id, homeAddress, 'lan');
  return added;
};
const addAddress = (machineId: string, address: string, scope: 'lan' | 'tailnet' | 'public' | 'private') =>
  database
    .insert(machineAddress)
    .values({
      machineId,
      address,
      family: 'ipv4',
      scope,
      source: 'entered',
      isPrimary: true,
      firstSeenAt: new Date(),
      lastSeenAt: new Date(),
    })
    .returning()
    .get().id;
const addressOf = (machineId: string) =>
  database.select().from(machineAddress).where(eq(machineAddress.machineId, machineId)).get()?.id ?? '';
function addGateway(name: string, host: string, hostKey: string, values: NewMachine = {}) {
  const { id } = machines.addMachine({
    name,
    kind: 'dedicated',
    hosting: 'home',
    lifecycle: 'active',
    isHomeGateway: true,
    ...values,
  });
  addAddress(id, host, 'tailnet');
  saveWay(id, host, { hostKey });
  return id;
}
const saveWay = (
  machineId: string,
  host: string,
  { hostKey, status = 'working' }: { hostKey: string; status?: SshAccessStatus },
) =>
  saveAccess(database, { machineId, host, port: 5822, username: adminUser }, { method: 'fleet_key', status, hostKey });
const setGateway = (status: SshAccessStatus) =>
  database.update(sshAccess).set({ status }).where(eq(sshAccess.machineId, gatewayId)).run();
const mark = (name: string) => writeFileSync(join(fakes, name), '');
const sshLog = () => (existsSync(join(fakes, 'ssh.log')) ? readFileSync(join(fakes, 'ssh.log'), 'utf8') : '');

const addSecondHome = () => {
  const london = database
    .insert(location)
    .values({ unlocode: 'GB LON', country: 'GB', code: 'lon', city: 'London', inUse: true })
    .returning()
    .get().id;
  const id = addGateway('reef', '100.64.0.6', keyOf('C'), { locationId: london });
  return { gatewayId: id, serverId: addAtHome('storm', { locationId: london }).id };
};

describe('the way into a home', () => {
  const routeTo = (machineId: string, host = homeAddress) => findRoute(database, { machineId, host });

  it('goes through the gateway of the same home, also when another home has the same addresses', () => {
    const other = addSecondHome();
    expect(routeTo(serverId)).toMatchObject({ kind: 'gateway', gateway: { machineId: gatewayId, host: '100.64.0.5' } });
    expect(routeTo(other.serverId)).toMatchObject({
      kind: 'gateway',
      gateway: { machineId: other.gatewayId, host: '100.64.0.6' },
    });
  });

  it('never asks a private address of a home directly', () => {
    setGateway('host_key_changed');
    expect(routeTo(serverId)).toMatchObject({ kind: 'blocked', problem: expect.stringContaining('has changed') });
    setGateway('refused');
    expect(routeTo(serverId)).toMatchObject({
      kind: 'blocked',
      problem: expect.stringContaining('no login of its own'),
    });
    database.update(machine).set({ isHomeGateway: false }).where(eq(machine.id, gatewayId)).run();
    expect(routeTo(serverId)).toMatchObject({
      kind: 'blocked',
      problem: expect.stringContaining('No machine at this'),
    });
    expect(readMachineAccess(database, serverId, settings)?.homeGateway).toBeNull();
  });

  it('is direct for every other address', () => {
    expect(routeTo(serverId, '100.64.0.9')).toEqual({ kind: 'direct' });
    expect(routeTo(serverId, '192.0.2.10')).toEqual({ kind: 'direct' });
    expect(routeTo(gatewayId, homeAddress)).toMatchObject({ kind: 'blocked' });
  });

  it('is a command that a shell reads as it was meant, whatever is in the folder, and has no name in it', () => {
    const access = saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    const directory = join(createTemporaryDirectory(), "it's 100% $HOME");
    mkdirSync(directory);
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const [option = ''] = sshOptions(access, files).filter((text) => text.startsWith('ProxyCommand='));
    expect(option).not.toMatch(/harbor|atlas/);
    // ssh turns every %% into one percent sign.
    const command = option.slice('ProxyCommand='.length).replaceAll('%%', '%');
    const words = execFileSync('sh', ['-c', `printf '%s\\n' ${command}`], { encoding: 'utf8' }).split('\n');
    expect(words).toEqual(
      expect.arrayContaining([
        `UserKnownHostsFile=${files.knownHostsFile}`,
        `HostKeyAlias=fleet-${gatewayId}`,
        'ForwardAgent=no',
        // What the gateway writes would be taken for a message of the login behind it.
        'LogLevel=QUIET',
        files.keyFiles.ed25519,
        `[${homeAddress}]:5822`,
        '100.64.0.5',
      ]),
    );
    expect(readFileSync(files.knownHostsFile, 'utf8')).toBe(
      `fleet-${serverId} ${keyOf('B')}\nfleet-${gatewayId} ${keyOf('A')}\n`,
    );
  });
});

it('has no name in the database that a shell could take for more than a word', () => {
  for (const name of ['x;$(id)', "it's", 'a b', '-W']) {
    const rename = () => database.update(machine).set({ name }).where(eq(machine.id, gatewayId)).run();
    expect(rename).toThrow('machine_name_format');
  }
});

describe('a machine behind the gateway', () => {
  const read = () => auditAlone({ database, settings, signal, machineId: serverId });

  it('is read by the scheduled check without anything of its own', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    expect(findWayIn(database, serverId, adminUser)?.route.kind).toBe('gateway');
    expect(await read()).toEqual({ audit: { schema_version: 1, sections: {} } });
  });

  it('has its checks filled by the full check and the hourly one, and names the gateway when that is off', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    const recorded = readFileSync('tests/recorded/fleetAudit/machine-after-setup.json', 'utf8');
    // The program prints one line.
    writeFileSync(join(fakes, 'audit.json'), JSON.stringify(JSON.parse(recorded)));
    database.update(machine).set({ manageLevel: 'manage' }).where(eq(machine.id, serverId)).run();
    const reads: MachineRead[] = [];
    const reading = { database, settings, signal, machineId: serverId, reads };
    const stateOf = (key: string) => readMachineChecks(database, serverId).checks.find((one) => one.key === key);
    await readMachine(reading);
    expect(reads).toMatchObject([{ machineId: serverId, save: expect.any(Number) }]);
    expect(stateOf('ssh_logins')?.state).not.toBe('unknown');
    await quickCheck(reading);
    expect(reads).toHaveLength(3);
    expect(stateOf('firewall_on')?.state).not.toBe('unknown');
    // No address of the home is asked from the central machine.
    expect(ports.probe).not.toHaveBeenCalled();
    mark('off-100.64.0.5');
    for (const task of [readMachine, quickCheck]) {
      await expect(task(reading)).rejects.toThrow('The home gateway harbor does not answer');
    }
    expect(stateOf('firewall_on')).toMatchObject({ state: 'unknown' });
  });

  it('says that the gateway is the reason when it does not answer or has another key', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    mark('off-100.64.0.5');
    expect(await read()).toEqual({ problem: expect.stringContaining('The home gateway harbor does not answer') });
    mark('changed-100.64.0.5');
    expect(await read()).toEqual({ problem: expect.stringContaining('The home gateway harbor shows another') });
  });

  it('is refused in the scheduled check with a clear text when it has another key', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    mark(`changed-${homeAddress}`);
    const problem = `The fingerprint of ${homeAddress} is not the one that you confirmed`;
    expect(await read()).toEqual({ problem: expect.stringContaining(problem) });
    expect(findWayIn(database, serverId, adminUser)?.status).toBe('working');
  });

  it('blames the gateway when that does not pass connections on', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    mark('off-192.168.1.20');
    expect(await read()).toEqual({ problem: expect.not.stringContaining('AllowTcpForwarding') });
    mark('forbidden-100.64.0.5');
    expect(await read()).toEqual({ problem: expect.stringContaining('AllowTcpForwarding yes') });
  });

  it('is asked after a lockdown with the host key of the gateway too', async () => {
    const hostKey = keyOf('B');
    const overTailnet = saveWay(serverId, '100.64.0.9', { hostKey });
    saveWay(serverId, homeAddress, { hostKey });
    database.update(machine).set({ lifecycle: 'draft' }).where(eq(machine.id, serverId)).run();
    startHostKeyReading(
      database,
      { machineId: serverId, connection: { addressId: addressOf(serverId), port: 22, username: 'root' } },
      { actor, settings },
    );
    const job = claimJob(database, Object.keys(jobDefinitions));
    if (!job) throw new Error('There is no job');
    const context: JobContext = {
      database,
      settings,
      job: { ...job, parameters: { fingerprint: fingerprintOf(hostKey) } },
      signal,
      directory: createTemporaryDirectory(),
      startedAt: new Date(),
      isLookingAgain: false,
      log: () => undefined,
      protectSecret: () => undefined,
    };
    const wayIn = { access: overTailnet, files: writeKnownSshFiles(context, overTailnet), sudoPassword: null };
    const answer = await askFromAnywhere(context, wayIn, (_, { access, files }) =>
      Promise.resolve([access.host, readFileSync(files.knownHostsFile, 'utf8')]),
    );
    expect(answer).toEqual([homeAddress, `fleet-${serverId} ${hostKey}\nfleet-${gatewayId} ${keyOf('A')}\n`]);
  });

  const readKey = async () => {
    database.update(machine).set({ lifecycle: 'draft' }).where(eq(machine.id, serverId)).run();
    const connection = { addressId: addressOf(serverId), port: 22, username: 'root' };
    const started = startHostKeyReading(database, { machineId: serverId, connection }, { actor, settings });
    if (!started.ok) return started.problem;
    const job = claimJob(database, Object.keys(jobDefinitions));
    if (!job) throw new Error('There is no job');
    await runJob(job, { database, settings, definitions: jobDefinitions, stopping: signal });
    return readJob(database, started.jobId, adminUser);
  };

  it('shows its fingerprint through the gateway', async () => {
    expect(await readKey()).toMatchObject({ state: 'succeeded' });
    expect(listAccess(database, serverId)[0]?.hostKey).toBe(keyOf('B'));
    expect(readMachineAccess(database, serverId, settings)).toMatchObject({
      homeGateway: { name: 'harbor' },
      ways: [{ fingerprint: fingerprintOf(keyOf('B')) }],
    });
  });

  it('says why nothing can be read', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    vi.spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValue(10 * 60_000);
    onTestFinished(() => void vi.restoreAllMocks());
    mark('refused-192.168.1.20');
    expect(await readKey()).toMatchObject({ state: 'failed', failureReason: 'connection_refused' });
  });

  it('is not looked for without a usable gateway', async () => {
    setGateway('refused');
    expect(await readKey()).toContain('no login of its own on the home gateway harbor');
    expect(sshLog()).toBe('');
  });
});

describe('the network check', () => {
  const check = () => readNetwork(database, settings, signal, []);
  const stateOf = (machineId: string) => readNetworkSnapshot(database, machineId)?.data;

  it('asks through the gateway, and calls only what has answered before offline', async () => {
    const router = addAtHome('router', { kind: 'network_device', primaryRoleId: null }).id;
    mark(`off-${homeAddress}`);
    await check();
    expect(stateOf(router)).toMatchObject({ isUp: null, problem: expect.stringContaining('never answered') });
    execFileSync('rm', [join(fakes, `off-${homeAddress}`)]);
    mark('page');
    await check();
    expect(stateOf(router)).toMatchObject({ isUp: true, responseMs: 1.25, pagePort: 443, problem: null });
    expect(readMonitoring(database).get(router)).toMatchObject({ status: 'healthy' });
    execFileSync('rm', [join(fakes, 'page')]);
    mark(`off-${homeAddress}`);
    await check();
    expect(stateOf(router)).toMatchObject({ isUp: false });
    expect(readMonitoring(database).get(router)).toMatchObject({ status: 'down' });
    database.update(machine).set({ alwaysOn: false }).where(eq(machine.id, router)).run();
    expect(readMonitoring(database).get(router)).toMatchObject({ status: 'offline', isDown: false });
    // A gateway that is off says nothing about what is behind it.
    mark('off-100.64.0.5');
    await check();
    expect(stateOf(router)).toMatchObject({ isUp: null, problem: expect.stringContaining('harbor does not answer') });
  });

  it('asks a device with a public address from here', async () => {
    const { id } = machines.addMachine({
      name: 'edge',
      kind: 'network_device',
      primaryRoleId: null,
      lifecycle: 'active',
    });
    addAddress(id, '198.51.100.4', 'public');
    ports.probe.mockImplementation((host, port) =>
      Promise.resolve(host === '198.51.100.4' && port === 80 ? 'open' : 'silent'),
    );
    await check();
    expect(stateOf(id)).toMatchObject({ isUp: true, pagePort: 80 });
  });

  it('forgets a machine that has joined the tailnet', async () => {
    await check();
    expect(stateOf(serverId)).toMatchObject({ isUp: true });
    addAddress(serverId, '100.64.0.9', 'tailnet');
    addAtHome('router', { kind: 'network_device', primaryRoleId: null });
    await check();
    expect(stateOf(serverId)).toBeUndefined();
  });

  it('has succeeded when there is nothing to ask, and forgets the last one', async () => {
    await check();
    addAddress(serverId, '100.64.0.9', 'tailnet');
    // A result with `skipped` would be shown as a check that cannot be read.
    expect(await check()).toBeUndefined();
    expect(stateOf(serverId)).toBeUndefined();
  });

  it('knows a refusal on a gateway in another language', async () => {
    vi.stubEnv('LC_ALL', 'de_DE.UTF-8');
    mark(`off-${homeAddress}`);
    mark('refuses');
    await check();
    expect(stateOf(serverId)).toMatchObject({ isUp: true, responseMs: null, pagePort: null });
  });

  it('does not take an answer in one home for one in another', async () => {
    const other = addSecondHome();
    await check();
    expect(stateOf(serverId)).toMatchObject({ isUp: true });
    // The gateway of its own home failed for a while, which is no other home.
    setGateway('host_key_changed');
    await check();
    setGateway('working');
    mark(`off-${homeAddress}`);
    await check();
    expect(stateOf(serverId)).toMatchObject({ isUp: false });
    const moved = database.select().from(machine).where(eq(machine.id, other.serverId)).get();
    database.update(machine).set({ locationId: moved?.locationId }).where(eq(machine.id, serverId)).run();
    await check();
    expect(stateOf(serverId)).toMatchObject({ isUp: null, problem: expect.stringContaining('never answered') });
  });

  it('believes only lines of the expected form', () => {
    const answers = parseAnswers('1 0.5 open silent\n2 - silent silent\n3 <b> open open\nWelcome\n4 - refused silent');
    expect([...answers.keys()]).toEqual([1, 2, 4]);
    expect(answers.get(2)?.isUp).toBe(false);
    expect(answers.get(4)).toEqual({ isUp: true, responseMs: null, pagePort: null });
  });
});

describe('the open ports of a home', () => {
  const say = (...addresses: string[]) =>
    writeFileSync(join(fakes, 'addresses'), addresses.map((address) => `${address}:41641\n`).join(''));
  const reads: MachineRead[] = [];
  const check = () => checkHomePorts(database, settings, signal, reads);
  const openPorts = () => readHomePorts(database, gatewayId)?.data.openPorts.map(({ port }) => port);
  const answerOn = (...open: number[]) =>
    ports.probe.mockImplementation((host, port) =>
      Promise.resolve(host === publicAddress && open.includes(port) ? 'open' : 'silent'),
    );

  it('lists them, tells the owner once, and keeps the address nowhere', async () => {
    say(publicAddress, publicAddress);
    answerOn(443, 8080);
    await check();
    expect(openPorts()).toEqual([443, 8080]);
    say(publicAddress, publicAddress);
    answerOn(8080);
    await check();
    expect(openPorts()).toEqual([8080]);
    expect(describeHomePorts(database, gatewayId)).toMatchObject({ problem: null, openPorts: [{ port: 8080 }] });
    say(publicAddress, publicAddress);
    answerOn(8080, 22);
    await check();
    const sent = database.select().from(notification).all();
    // What was open at the first look can be meant so. The next one is news, and is sent at once.
    expect(sent.map(({ title, severity }) => [title, severity])).toEqual([
      ['Ports 443, 8080 are open at the home of harbor', 'warning'],
      ['Port 22 is open at the home of harbor', 'critical'],
    ]);
    expect(database.select({ taskKey: taskRequest.taskKey }).from(taskRequest).all()).toEqual([
      { taskKey: 'notifications_send' },
    ]);
    expect(database.transaction((transaction) => writeDailySummary(transaction))).toBe(true);
    const summary = database.select().from(notification).all().at(-1);
    expect(summary?.body).toContain('Ports 443, 8080 are open at the home of harbor');
    expect(summary?.body).not.toContain(publicAddress);
    // Two logins on the gateway for each look, without anything that it wrote.
    expect(reads).toHaveLength(6);
    expect(reads[0]).toEqual({
      machineId: gatewayId,
      login: expect.any(Number),
      program: expect.any(Number),
      save: null,
      answerBytes: expect.any(Number),
    });
    const stored = JSON.stringify([sent, database.select().from(snapshot).all(), sshLog()]);
    expect(stored).not.toContain(publicAddress);
  });

  it('looks again when the address changed during the look, and gives up after the second time', async () => {
    say('203.0.113.6', publicAddress, publicAddress, publicAddress);
    answerOn(22);
    await check();
    expect(openPorts()).toEqual([22]);
    say('203.0.113.6', '203.0.113.5', '203.0.113.4', '203.0.113.3');
    await expect(check()).rejects.toThrow('changed during the look');
    // What was found before stays, with the reason why it is old.
    expect(readHomePorts(database, gatewayId)?.data).toMatchObject({
      openPorts: [{ port: 22 }],
      problem: expect.stringContaining('changed'),
    });
  });

  it('asks nobody when the address is not one of a home', async () => {
    const rented = machines.addMachine({ name: 'edge', lifecycle: 'active' }).id;
    addAddress(rented, publicAddress, 'public');
    for (const address of [publicAddress, '192.168.1.1', '100.64.0.9', '127.0.0.1']) {
      say(address, address);
      const problem = await check().catch((error: unknown) => String(error));
      expect(problem).toMatch(/hidden|could not find out/);
      expect(problem).not.toContain(address);
    }
    expect(ports.probe).not.toHaveBeenCalled();
  });

  it('forgets what it saw when the gateway has moved to another home meanwhile', async () => {
    const london = addSecondHome();
    database.delete(sshAccess).where(eq(sshAccess.machineId, london.gatewayId)).run();
    database.update(machine).set({ isHomeGateway: false }).where(eq(machine.id, london.gatewayId)).run();
    const { locationId } = database.select().from(machine).where(eq(machine.id, london.gatewayId)).get() ?? {};
    say(publicAddress, publicAddress);
    ports.probe.mockImplementation((_, port) => {
      database.update(machine).set({ locationId }).where(eq(machine.id, gatewayId)).run();
      return Promise.resolve(port === 443 ? 'open' : 'silent');
    });
    await check();
    expect(openPorts()).toBeUndefined();
    expect(database.select().from(notification).all()).toEqual([]);
  });

  it('asks the ports on which a machine of the home listens, but not those that nobody outside can reach', async () => {
    const socket = { address: '0.0.0.0', interface: null, processes: [] };
    const value = [
      { ...socket, protocol: 'tcp', port: 45_001, scope: 'any' },
      { ...socket, protocol: 'udp', port: 45_002, scope: 'any' },
      { ...socket, protocol: 'tcp', port: 45_003, scope: 'loopback' },
    ];
    const payload = { schema_version: 1, sections: { exposure: { listening: { status: 'known', value } } } };
    database
      .insert(snapshot)
      .values({ machineId: serverId, integration: 'fleet_audit', payload, fetchedAt: new Date() })
      .run();
    say(publicAddress, publicAddress);
    await check();
    const asked = ports.probe.mock.calls.map(([, port]) => port).filter((port) => port > 45_000 && port < 45_010);
    expect(asked).toEqual([45_001]);
  });

  it('does not believe a provider that answers on every port', async () => {
    say(publicAddress, publicAddress);
    ports.probe.mockResolvedValue('open');
    await expect(check()).rejects.toThrow('Nearly every port answers');
    expect(database.select().from(notification).all()).toEqual([]);
  });

  it('reads only a public IPv4 address from the answer of the gateway', () => {
    expect(parseHomeAddress('{"GlobalV4":"203.0.113.7:41641"}')).toBe('203.0.113.7');
    for (const answer of ['', '{}', '{"GlobalV4":""}', '{"GlobalV4":"10.0.0.1:1"}', '{"GlobalV4":"$(id):1"}', '[]']) {
      expect(parseHomeAddress(answer)).toBeNull();
    }
  });
});
