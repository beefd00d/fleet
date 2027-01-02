import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { acceptCheck } from '../../src/server/checks/accept';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  event,
  expectedState,
  location,
  machine,
  machineAddress,
  notification,
  snapshot,
  setting,
  sshAccess,
  taskRequest,
} from '../../src/server/database/schema';
import { findRoute } from '../../src/server/home/homeGateway';
import { describeHomePorts, readHomePorts, readNetworkSnapshot } from '../../src/server/home/homeSnapshots';
import { startHostKeyReading } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { checkNow, readChecksPage, readMachineChecks } from '../../src/server/checks/readChecks';
import { writeDailySummary } from '../../src/server/notifications/dailySummary';
import { readJob } from '../../src/server/jobs/readJobs';
import { assignMachine, updateMachine } from '../../src/server/machines/changeMachine';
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
    // Three sections: nobody has seen SSH of this home from outside, so the mark of a lockdown is read too.
    await quickCheck(reading);
    expect(reads).toHaveLength(4);
    expect(stateOf('firewall_on')?.state).not.toBe('unknown');
    // No address of the home is asked from the central machine.
    expect(ports.probe).not.toHaveBeenCalled();
    mark('off-100.64.0.5');
    for (const task of [readMachine, quickCheck]) {
      await expect(task(reading)).rejects.toThrow('The home gateway harbor does not respond');
    }
    expect(stateOf('firewall_on')).toMatchObject({ state: 'unknown' });
  });

  it('says that the gateway is the reason when it does not answer or has another key', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    mark('off-100.64.0.5');
    expect(await read()).toEqual({ problem: expect.stringContaining('The home gateway harbor does not respond') });
    mark('changed-100.64.0.5');
    expect(await read()).toEqual({ problem: expect.stringContaining('The home gateway harbor shows a different') });
  });

  it('is refused in the scheduled check with a clear text when it has another key', async () => {
    saveWay(serverId, homeAddress, { hostKey: keyOf('B') });
    mark(`changed-${homeAddress}`);
    const problem = `The fingerprint of ${homeAddress} is not the one you confirmed`;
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
      secrets: new Set(),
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
    return readJob(database, started.jobId, settings);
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
    expect(stateOf(router)).toMatchObject({ isUp: null, problem: expect.stringContaining('never responded') });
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
    expect(stateOf(router)).toMatchObject({ isUp: null, problem: expect.stringContaining('harbor does not respond') });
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
    expect(stateOf(serverId)).toMatchObject({ isUp: null, problem: expect.stringContaining('never responded') });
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

  const look = async (...open: number[]) => {
    say(publicAddress, publicAddress);
    answerOn(...open);
    await check();
  };
  const readPorts = () =>
    readMachineChecks(database, gatewayId).checks.find(({ key }) => key === 'exposure_home_ports');
  const findings = () => readPorts()?.differences.map(({ actual, severity }) => [actual, severity]);
  const describePort = (port: number) => `Port ${port} answers at the public address of the home`;
  const accept = (port: number) => {
    const seen = (readPorts()?.differences ?? [])
      .filter(({ actual }) => actual === describePort(port))
      .map(({ mark: shown }) => shown);
    const input = { machineId: gatewayId, checkKey: 'exposure_home_ports', reason: 'I opened it', seen } as const;
    expect(acceptCheck(database, input, actor)).toEqual({ ok: true });
  };
  const messages = () => database.select().from(notification).all();
  const isAtRisk = () =>
    readMonitoring(database, { machineId: gatewayId }).get(gatewayId)?.reasons.includes('Critical finding: Exposure');
  beforeEach(() => void database.update(machine).set({ manageLevel: 'manage' }).run());

  it('lists them as findings, tells the owner once, and keeps the address nowhere', async () => {
    await look(443, 8080);
    expect(openPorts()).toEqual([443, 8080]);
    // What was open at the first look can be meant so.
    expect(findings()).toEqual([
      [describePort(443), 'warning'],
      [describePort(8080), 'warning'],
    ]);
    expect(messages()).toEqual([]);
    expect(isAtRisk()).toBe(false);
    await look(8080);
    expect(findings()).toEqual([[describePort(8080), 'warning']]);
    expect(describeHomePorts(database, gatewayId)).toMatchObject({ problem: null, openPorts: [{ port: 8080 }] });
    // The next one is news, and is sent at once.
    await look(8080, 22);
    await look(8080, 22);
    expect(findings()).toEqual([
      [describePort(22), 'critical'],
      [describePort(8080), 'warning'],
    ]);
    expect(isAtRisk()).toBe(true);
    const sent = messages();
    expect(sent).toMatchObject([{ severity: 'critical', title: 'harbor: a critical finding', machineId: gatewayId }]);
    expect(sent[0]?.body).toContain(describePort(22));
    expect(sent[0]?.body).toContain('UPnP');
    expect(sent[0]?.body).not.toContain('broken in');
    expect(database.select({ taskKey: taskRequest.taskKey }).from(taskRequest).all()).toEqual([
      { taskKey: 'notifications_send' },
    ]);
    expect(database.transaction((transaction) => writeDailySummary(transaction))).toBe(true);
    const summary = messages().at(-1);
    expect(summary?.body).toContain('Port 8080 of the home was open');
    expect(summary?.body).not.toContain('Port 22 ');
    // Two logins on the gateway for each look, without anything that it wrote.
    expect(reads).toHaveLength(8);
    expect(reads[0]).toEqual({
      machineId: gatewayId,
      login: expect.any(Number),
      program: expect.any(Number),
      save: null,
      answerBytes: expect.any(Number),
    });
    const tables = [notification, snapshot, checkResult, event].map((table) => database.select().from(table).all());
    expect(JSON.stringify([tables, sshLog()])).not.toContain(publicAddress);
  });

  it('is silent about a port that the owner accepted, also when it is closed for one look', async () => {
    await look();
    await look(8123, 22);
    accept(8123);
    expect(findings()).toEqual([[describePort(22), 'critical']]);
    accept(22);
    expect(readPorts()?.state).toBe('ok');
    expect(isAtRisk()).toBe(false);
    await look(22);
    await look(8123, 22);
    expect(readPorts()?.state).toBe('ok');
    expect(messages()).toHaveLength(1);
  });

  it('asks a known port again before it counts as closed, and believes a refusal', async () => {
    await look(443);
    say(publicAddress, publicAddress);
    let lost = 1;
    ports.probe.mockImplementation((_, port) => Promise.resolve(port === 443 && (lost -= 1) < 0 ? 'open' : 'silent'));
    await check();
    expect(findings()).toEqual([[describePort(443), 'warning']]);
    say(publicAddress, publicAddress);
    ports.probe.mockReset().mockResolvedValue('refused');
    await check();
    expect(findings()).toEqual([]);
    expect(ports.probe.mock.calls.filter(([, port]) => port === 443)).toHaveLength(1);
  });

  it('keeps a finding when the central machine itself has no way out', async () => {
    await look();
    await look(22);
    say(publicAddress, publicAddress);
    ports.probe.mockResolvedValue('no_route');
    await expect(check()).rejects.toThrow('could not connect to the internet');
    expect(readPorts()).toMatchObject({ state: 'unknown', differences: [{ severity: 'critical' }] });
    await look(22);
    expect(messages()).toHaveLength(1);
  });

  it('keeps asking an accepted port that is none of the usual ones', async () => {
    const unusual = 45_001;
    const expected = { items: [{ id: `home-port|${unusual}`, value: describePort(unusual) }] };
    database
      .insert(expectedState)
      .values({ machineId: gatewayId, checkKey: 'exposure_home_ports', expected, setBy: 'owner' })
      .run();
    await look(unusual);
    expect(openPorts()).toEqual([unusual]);
    expect(readPorts()?.state).toBe('ok');
  });

  it('keeps a finding while nobody can look, and leaves it alone in the checks of the machine itself', async () => {
    await look();
    await look(22);
    mark('off-100.64.0.5');
    await expect(check()).rejects.toThrow();
    expect(readPorts()).toMatchObject({ state: 'unknown', differences: [{ severity: 'critical' }] });
    expect(isAtRisk()).toBe(true);
    const before = readPorts();
    const target = database.select().from(machine).where(eq(machine.id, gatewayId)).get();
    if (!target) throw new Error('No gateway');
    const outside = { answers: [], problems: [], notChecked: [] };
    const found = { machine: target, audit: { problem: 'no response in time' }, outside, now: new Date() };
    database.transaction((transaction) => saveResults(transaction, readSubject(transaction, settings, found)));
    expect(readPorts()).toEqual(before);
    expect(messages()).toHaveLength(1);
  });

  it('says that nobody looks at the home of Fleet itself, without a warning', async () => {
    database.update(machine).set({ isCentral: true }).where(eq(machine.id, gatewayId)).run();
    await check();
    expect(readPorts()).toMatchObject({ state: 'not_checked', note: expect.stringContaining('from outside') });
  });

  it('has no findings for a gateway that Fleet has not set up yet', async () => {
    database.update(machine).set({ manageLevel: 'record' }).where(eq(machine.id, gatewayId)).run();
    await look(22);
    expect(openPorts()).toEqual([22]);
    expect(database.select().from(checkResult).all()).toEqual([]);
  });

  const seenVersion = (machineId: string) => {
    const { updatedAt } = database.select().from(machine).where(eq(machine.id, machineId)).get() ?? {};
    return { machineId, seenUpdatedAt: updatedAt?.getTime() ?? 0 };
  };
  const setHomeGateway = (machineId: string, isHomeGateway: boolean) =>
    expect(
      updateMachine(database, { ...seenVersion(machineId), changes: { isHomeGateway, alwaysOn: true } }, actor),
    ).toEqual({ ok: true });
  const moveGateway = (locationId: string) => {
    const { primaryRoleId } = database.select().from(machine).where(eq(machine.id, gatewayId)).get() ?? {};
    const input = { ...seenVersion(gatewayId), primaryRoleId: primaryRoleId ?? null, locationId, newIdentifier: null };
    expect(assignMachine(database, input, actor)).toEqual({ ok: true });
  };
  const hasNothing = (machineId: string) => {
    expect(readHomePorts(database, machineId)).toBeNull();
    for (const table of [checkResult, expectedState]) {
      expect(database.select().from(table).where(eq(table.machineId, machineId)).all()).toEqual([]);
    }
  };
  /** Port 8123 is accepted, and 22 is open and critical. */
  const findPorts = async () => {
    await look();
    await look(8123, 22);
    accept(8123);
  };

  it('shows the open ports of its home while Fleet has not set it up, and nothing old', async () => {
    await findPorts();
    const [ofHome] = database.select().from(checkResult).all();
    if (!ofHome) throw new Error('The home has no result');
    database
      .insert(checkResult)
      .values({ ...ofHome, id: undefined, checkKey: 'hostname', severity: 'warning' })
      .run();
    database.update(machine).set({ manageLevel: 'record' }).where(eq(machine.id, gatewayId)).run();
    expect(isAtRisk()).toBe(true);
    const shown = readMachineChecks(database, gatewayId);
    expect(shown.isChecked).toBe(false);
    expect(shown.checks.map(({ key }) => key)).toEqual(['exposure_home_ports']);
    expect(findings()).toEqual([[describePort(22), 'critical']]);
    expect(readChecksPage(database).checks.map(({ machineId }) => machineId)).toContain(gatewayId);
  });

  it('keeps what was found and accepted when the gateway is switched off and on at the same home', async () => {
    await findPorts();
    const [before, sent] = [readPorts(), messages().length];
    setHomeGateway(gatewayId, false);
    hasNothing(gatewayId);
    expect(isAtRisk()).toBe(false);
    setHomeGateway(gatewayId, true);
    expect(readPorts()).toEqual(before);
    expect(isAtRisk()).toBe(true);
    await look(8123, 22, 3389);
    expect(findings()).toEqual([
      [describePort(22), 'critical'],
      [describePort(3389), 'critical'],
    ]);
    // Only for the new port.
    expect(messages()).toHaveLength(sent + 1);
    expect(messages().at(-1)?.body).not.toContain(describePort(22));
  });

  it('gives them to another machine that becomes the gateway of the same home', async () => {
    await findPorts();
    const sent = messages().length;
    setHomeGateway(gatewayId, false);
    const old = gatewayId;
    addAddress(serverId, '100.64.0.7', 'tailnet');
    saveWay(serverId, '100.64.0.7', { hostKey: keyOf('D') });
    setHomeGateway(serverId, true);
    gatewayId = serverId;
    hasNothing(old);
    expect(findings()).toEqual([[describePort(22), 'critical']]);
    expect(readPorts()?.accepted).toMatchObject({ by: 'owner', reason: 'I opened it' });
    await look(8123, 22);
    expect(findings()).toEqual([[describePort(22), 'critical']]);
    expect(messages()).toHaveLength(sent);
  });

  it('lets a finding end that a gateway took over before Fleet has set it up', async () => {
    await findPorts();
    setHomeGateway(gatewayId, false);
    database.update(machine).set({ manageLevel: 'record' }).where(eq(machine.id, serverId)).run();
    addAddress(serverId, '100.64.0.7', 'tailnet');
    saveWay(serverId, '100.64.0.7', { hostKey: keyOf('D') });
    setHomeGateway(serverId, true);
    gatewayId = serverId;
    expect(isAtRisk()).toBe(true);
    await look(8123);
    expect(isAtRisk()).toBe(false);
  });

  it('gives nothing to the central machine, which cannot look, and keeps it for the next gateway', async () => {
    await findPorts();
    const before = readPorts();
    const first = gatewayId;
    setHomeGateway(first, false);
    database.update(machine).set({ isCentral: true }).where(eq(machine.id, serverId)).run();
    addAddress(serverId, '100.64.0.7', 'tailnet');
    setHomeGateway(serverId, true);
    gatewayId = serverId;
    await check();
    expect(readPorts()).toMatchObject({ state: 'not_checked', differences: [] });
    setHomeGateway(serverId, false);
    setHomeGateway(first, true);
    gatewayId = first;
    expect(readPorts()).toEqual(before);
  });

  it('forgets them when the home had no gateway for more than a day', async () => {
    await findPorts();
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    setHomeGateway(gatewayId, false);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
    setHomeGateway(gatewayId, true);
    hasNothing(gatewayId);
    await look(22);
    expect(findings()).toEqual([[describePort(22), 'warning']]);
    setHomeGateway(gatewayId, false);
    const saved = () => JSON.stringify(database.select().from(setting).all());
    expect(saved()).toContain(describePort(22));
    expect(saved()).not.toContain(publicAddress);
    vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000 + 1);
    await check();
    expect(saved()).not.toContain(describePort(22));
  });

  it('starts anew at another home, and finds them again when it comes back', async () => {
    await findPorts();
    const before = readPorts();
    const home = database.select().from(machine).where(eq(machine.id, gatewayId)).get()?.locationId ?? '';
    const london = database
      .insert(location)
      .values({ unlocode: 'GB LON', country: 'GB', code: 'lon', city: 'London', inUse: true })
      .returning()
      .get().id;
    moveGateway(london);
    hasNothing(gatewayId);
    await look(8123);
    expect(findings()).toEqual([[describePort(8123), 'warning']]);
    moveGateway(home);
    expect(readPorts()).toEqual(before);
  });

  it('looks at the home again with Check now on its gateway, but not within an hour', async () => {
    const asked = () => database.select({ taskKey: taskRequest.taskKey }).from(taskRequest).all();
    expect(checkNow(database, { machineId: serverId, actor, auditDirectory: undefined })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ taskKey: 'full_check' }]);
    expect(checkNow(database, { machineId: gatewayId, actor, auditDirectory: undefined })).toMatchObject({ ok: true });
    expect(asked()).toContainEqual({ taskKey: 'home_ports_check' });
    database.delete(taskRequest).run();
    await look();
    expect(checkNow(database, { machineId: gatewayId, actor, auditDirectory: undefined })).toMatchObject({ ok: true });
    expect(asked()).toEqual([{ taskKey: 'full_check' }]);
  });

  it('looks again when the address changed during the look, and gives up after the second time', async () => {
    say('203.0.113.6', publicAddress, publicAddress, publicAddress);
    answerOn(22);
    await check();
    expect(openPorts()).toEqual([22]);
    say('203.0.113.6', '203.0.113.5', '203.0.113.4', '203.0.113.3');
    await expect(check()).rejects.toThrow('changed twice during the check');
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
    await expect(check()).rejects.toThrow('Nearly every port responds');
    expect(database.select().from(notification).all()).toEqual([]);
  });

  it('reads only a public IPv4 address from the answer of the gateway', () => {
    expect(parseHomeAddress('{"GlobalV4":"203.0.113.7:41641"}')).toBe('203.0.113.7');
    for (const answer of ['', '{}', '{"GlobalV4":""}', '{"GlobalV4":"10.0.0.1:1"}', '{"GlobalV4":"$(id):1"}', '[]']) {
      expect(parseHomeAddress(answer)).toBeNull();
    }
  });
});
