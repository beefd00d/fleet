import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  dnsRecord,
  domain,
  event,
  expectedState,
  fleetKey,
  job,
  jobStep,
  machine,
  machineAddress,
  role,
  snapshot,
  sshAccess,
} from '../../src/server/database/schema';
import { previewMachineNames } from '../../src/server/dns/machineNames';
import { dokployReadAccess, dokploySetupAccess } from '../../src/server/dokploy/dokployAccess';
import { readDokployOfMachine } from '../../src/server/dokploy/registration';
import { savePorkbunKeys } from '../../src/server/integrations/porkbunAccess';
import { readProxmoxToken } from '../../src/server/integrations/proxmoxAccess';
import { savePulseAccess } from '../../src/server/integrations/pulseAccess';
import { readPulseUsage } from '../../src/server/machines/pulseUsage';
import {
  queueNamesUpdate,
  runJobAgain,
  startHostKeyReading,
  startLoginTest,
  startPulseInstallation,
  startRegistration,
  startSetup,
} from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readJob, readJobLog } from '../../src/server/jobs/readJobs';
import { readSetupPlan } from '../../src/server/jobs/setupPlan';
import { listGuests } from '../../src/server/machines/proxmoxFacts';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { readMachineAccess, saveAccess, setAccessStatus } from '../../src/server/ssh/access';
import { fingerprintOf } from '../../src/server/ssh/fingerprint';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { jobStepKeys, fleetSshPort, type Login, type SshAccessStatus } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { readProxmoxNodes } from '../../src/worker/readProxmoxNodes';
import { runJob } from '../../src/worker/runJob';
import type { PortAnswer } from '../../src/worker/ssh';
import {
  dokployPrivateKey,
  dokployPublicKey,
  startDokployWithServers,
  type DokployWithServers,
} from '../fakeDokployServers';
import { exampleKeys, startFakePorkbun } from '../fakePorkbun';
import { atlasItem, startFakePulse, type FakePulse } from '../fakePulse';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

/** What answers on the tailnet address, by port. Every other port of it is silent. */
let tailnetPorts: Record<number, 'accepts' | 'refuses'> = {};
vi.mock('node:net', async (importOriginal) => {
  const net = await importOriginal<typeof import('node:net')>();
  const connect = (target: { host: string; port: number }) => {
    if (target.host !== '100.64.0.9') return net.connect(target);
    const socket = new net.Socket();
    const answer = tailnetPorts[target.port];
    queueMicrotask(() => {
      if (answer === 'accepts') socket.emit('connect');
      else if (answer === 'refuses') socket.emit('error', Object.assign(new Error(), { code: 'ECONNREFUSED' }));
      else socket.emit('timeout');
    });
    return socket;
  };
  return { ...net, connect };
});

const actor = 'owner@example.dev';
const adminUser = 'alex';
const password = 'correct horse';
const authKey = 'tskey-auth-kExample1CNTRL-abcdefgh';
const passwordLogin: Extract<Login, { method: 'password' }> = { method: 'password', password, sudoPassword: null };

/** Programs that stand in for the real ones. They keep what they were given in the folder they are in. */
const programs = {
  'ssh-keyscan': 'echo "192.0.2.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExample"',
  sshpass: `read -r given <&3
if [ "$given" != "${password}" ]; then echo "Permission denied, please try again." >&2; exit 5; fi
shift 2; exec "$@"`,
  ssh: `for command; do :; done
printf '%s\\n' "$*" >> "$here/ssh.log"
if [ -e "$here/slow-$command" ]; then sleep 30; fi
for argument; do if [ -e "$here/closed-$argument" ]; then echo 'Permission denied (publickey).' >&2; exit 255; fi; done
asks_for_sudo=no
if [ -e "$here/sudo-asks" ]; then case "$*" in *' -l debian '*) asks_for_sudo=yes ;; esac; fi
case "$command" in
  'sudo -n true') if [ "$asks_for_sudo" = yes ]; then echo 'sudo: a password is required' >&2; exit 1; fi ;;
  *authorized_keys*) cat > "$here/added-key" ;;
  *'sudo -S'*) input=$(cat)
    if [ "$asks_for_sudo" = yes ]; then case "$input" in
      "${password}
"*) ;;
      '
'*) echo 'sudo=password'; exit ;;
      *) echo 'sudo=refused'; exit ;;
    esac; fi
    case "$input" in
      *END_OF_FLEET_AUDIT*) echo 'Welcome to this machine'; audit=before
        if [ -e "$here/joined" ]; then audit=joined; fi
        cat "$here/audit.json" 2> /dev/null || cat "$here/audit-$audit.json"; exit ;;
      *END_OF_TOKEN*) echo "$input" > "$here/pulse-token" ;;
      *pveproxy-ssl.pem*) echo 'sudo=works'; echo "sha256 Fingerprint=$(printf 'AB:%.0s' $(seq 31))CD"; exit ;;
      *END_OF_PROGRAM*) echo "$input" > "$here/token-program"; cat "$here/token.json"; exit ;;
      *pveversion*) echo 'sudo=works'; cat "$here/node"; exit ;;
      */var/lib/tailscale*) echo "$input" | sed "1d; s#/var/lib/#$here/machine/#; s#/etc/#$here/machine/#g" | /bin/sh; exit ;;
    esac
    printf 'sudo=works\\nsystem=debian-13\\nprocessor=x86_64\\nsystemd=runs\\nmemory=3900\\ndisk=70\\n'
    if [ -e "$here/occupied" ]; then echo "used=port 80 is in use"; fi ;;
  *'fleet-rollback status'*) echo "{\\"armed\\":$(if [ -e "$here/armed" ]; then echo true; else echo false; fi),\\"seconds_left\\":null,\\"last_run\\":null}"
    if [ -e "$here/mark" ]; then cat "$here/mark"; fi ;;
  *'fleet-remove-access status'*) echo "{\\"armed\\":$(if [ -e "$here/key-armed" ]; then echo true; else echo false; fi),\\"seconds_left\\":200,\\"last_undone\\":null}" ;;
  *'fleet-remove-access confirm') rm "$here/key-armed"; echo '{"confirmed":true,"notes":[]}' ;;
  *'fleet-rollback confirm lockdown') rm "$here/armed"
    echo '{"locked_down":true,"confirmed_at":"2026-12-30T08:10:00Z"}' > "$here/mark" ;;
  'tailscale status'*) if [ -e "$here/joined" ]; then
    echo '{"BackendState":"Running","Self":{"DNSName":"atlas.example.ts.net.","TailscaleIPs":["100.64.0.9"]}}'; fi ;;
esac`,
  'ansible-playbook': `echo "$4" >> "$here/tags"; echo "$5" >> "$here/playbooks"; cat "$2" > "$here/inventory-$4"
if [ -e "$here/closed-root" ] && grep -qF '"ansible_user": "root"' "$2"; then
  echo '{"_event":"v2_runner_on_unreachable","task":{"name":"Gathering Facts"},"hosts":{"atlas":{"msg":"Permission denied (publickey)."}}}'; exit 4
fi
if [ -e "$here/cut-off-$4" ]; then rm "$here/cut-off-$4"; touch "$here/closed-root"; sleep 30; fi
if [ "$4" = tailscale ]; then touch "$here/joined"; fi
if [ "$4" = lockdown ]; then touch "$here/armed"; fi
if [ "$4" = remove_access ] && [ ! -e "$here/fail-$4" ]; then touch "$here/key-armed"; fi
printf '{"_event":"v2_runner_on_ok","task":{"name":"%s : Say"},"hosts":{"atlas":{"action":"debug","msg":"%s"}}}\\n' "$4" "$(tr -d '\\n"' < "$2")"
if [ -e "$here/lost-$4" ]; then
  echo '{"_event":"v2_runner_on_unreachable","task":{"name":"Turn the firewall on"},"hosts":{"atlas":{"msg":"gone"}}}'; exit 4
fi
if [ -e "$here/fail-$4" ]; then
  echo '{"_event":"v2_runner_on_failed","task":{"name":"Install"},"hosts":{"atlas":{"msg":"No space left"}}}'; exit 2
fi
echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":0}}}'`,
};

/** What fleet-audit says about SSH on a machine after its lockdown. */
const closedSsh = {
  ssh: { listening: { status: 'known', value: [{ address: '0.0.0.0', port: 5822 }] } },
  firewall: { ssh_openings: { status: 'known', value: [] } },
};
/** What it says when a test does not write another `audit.json`: before the machine joined the tailnet, and since. */
const auditWith = (addresses: { address: string; scope: string; interface: string }[]) => {
  const value = addresses.map((address) => ({ ...address, family: 'ipv4', prefix_length: 32 }));
  return JSON.stringify({
    schema_version: 1,
    sections: { ...closedSsh, network: { addresses: { status: 'known', value } } },
  });
};
const ownAddress = { address: '127.0.0.1', scope: 'public', interface: 'eth0' };
const joinedAddress = { address: '100.64.0.9', scope: 'tailnet', interface: 'tailscale0' };

/** Whether the public ports of the node still answer after its firewall is on. */
let isStillOpen = false;
// No test may ask a real port, and this computer can have an SSH server.
const ports = vi.hoisted(() => ({ probe: vi.fn(), wait: vi.fn(), realWait: vi.fn() }));
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => {
  const original = await importOriginal();
  ports.realWait.mockImplementation(original.waitForPort);
  ports.wait.mockImplementation(ports.realWait);
  return { ...original, probePort: ports.probe, waitForPort: ports.wait };
});

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machineId: string;
let connection: { addressId: string; port: number; username: string };

beforeEach(async () => {
  ports.probe.mockReset().mockImplementation(() => Promise.resolve(isStillOpen ? 'open' : 'silent'));
  fakes = createTemporaryDirectory();
  for (const [name, script] of Object.entries(programs)) {
    writeFileSync(join(fakes, name), `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
    chmodSync(join(fakes, name), 0o700);
  }
  writeFileSync(join(fakes, 'audit-before.json'), auditWith([ownAddress]));
  writeFileSync(join(fakes, 'audit-joined.json'), auditWith([ownAddress, joinedAddress]));
  const directory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: adminUser,
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
    FLEET_TAILSCALE_CLIENT_ID: 'client',
    FLEET_TAILSCALE_CLIENT_SECRET: 'tskey-client-secret',
  });
  database = await createDatabase();
  mkdirSync(join(directory, 'keys'), { mode: 0o700 });
  await makeMissingFleetKeys(database, settings);
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  const { fetch: realFetch } = globalThis;
  vi.stubGlobal('fetch', (url: string, request?: RequestInit) =>
    url.startsWith('https://api.tailscale.com/')
      ? Promise.resolve(
          Response.json(url.endsWith('/oauth/token') ? { access_token: 'token' } : { id: 'kExample', key: authKey }),
        )
      : realFetch(url, request),
  );

  const server = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => {
    server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'draft' }).id;
  const seenAt = new Date();
  const { id: addressId } = database
    .insert(machineAddress)
    .values({
      machineId,
      address: '127.0.0.1',
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      isPrimary: true,
      firstSeenAt: seenAt,
      lastSeenAt: seenAt,
    })
    .returning()
    .get();
  connection = { addressId, port: (server.address() as AddressInfo).port, username: 'root' };
});

const runNext = (stopping = new AbortController().signal) => {
  const claimedJob = claimJob(database, Object.keys(jobDefinitions));
  if (!claimedJob) throw new Error('There is no job');
  return runJob(claimedJob, { database, settings, definitions: jobDefinitions, stopping });
};
const options = () => ({ actor, settings });

async function readFingerprint() {
  expect(startHostKeyReading(database, { machineId, connection }, options())).toMatchObject({ ok: true });
  await runNext();
  const fingerprint = readMachineAccess(database, machineId, settings)?.ways[0]?.fingerprint ?? '';
  expect(fingerprint).toMatch(/^SHA256:/);
  return fingerprint;
}
async function start(login: Login) {
  const fingerprint = await readFingerprint();
  return startSetup(database, { machineId, connection, fingerprint, login, tryAnyway: false }, options());
}
async function setUp(login: Login) {
  const result = await start(login);
  if (!result.ok) throw new Error(result.problem);
  await runNext();
  return result.jobId;
}
const read = (id: string) => readJob(database, id, settings);
const stateOf = (id: string) =>
  Object.fromEntries(read(id)?.steps.map(({ key, state, note }) => [key, { state, note }]) ?? []);
const lifecycle = () => database.select().from(machine).where(eq(machine.id, machineId)).get()?.lifecycle;
const tagsRun = () => readFileSync(join(fakes, 'tags'), 'utf8').trim().split('\n');

describe('setting up a machine', () => {
  it('goes from a password to a machine on the tailnet, and stores no secret', async () => {
    const id = await setUp(passwordLogin);
    expect(stateOf(id)).toMatchObject({
      preflight: { state: 'succeeded' },
      dns: { state: 'skipped' },
      tailscale: { state: 'succeeded' },
      verify_tailnet: { state: 'succeeded' },
      lockdown: { state: 'succeeded' },
      finalize: { state: 'succeeded' },
    });
    expect(read(id)).toMatchObject({ state: 'succeeded', needsLogin: false });
    expect(lifecycle()).toBe('active');
    expect(tagsRun()).toEqual(['base', 'user', 'sshd', 'tailscale', 'firewall', 'docker', 'audit', 'lockdown']);
    // Nothing runs on a new machine yet, so it may restart.
    expect(readFileSync(join(fakes, 'inventory-lockdown'), 'utf8')).toContain('"fleet_lockdown_reboot": true');
    expect(readFileSync(join(fakes, 'added-key'), 'utf8')).toMatch(/^ssh-ed25519 /);
    // The best way in changes as the setup goes on.
    expect(readFileSync(join(fakes, 'inventory-base'), 'utf8')).toContain('"ansible_user": "root"');
    expect(readFileSync(join(fakes, 'inventory-docker'), 'utf8')).toContain('"ansible_host": "100.64.0.9"');
    expect(readFileSync(join(fakes, 'inventory-tailscale'), 'utf8')).toContain(authKey);

    const stored = JSON.stringify([
      database.select().from(jobStep).all(),
      database.select().from(event).all(),
      database.select().from(sshAccess).all(),
    ]);
    for (const secret of [password, authKey, 'tskey-client-secret', 'PRIVATE KEY']) {
      expect(stored).not.toContain(secret);
    }
    expect(readFileSync(join(fakes, 'ssh.log'), 'utf8')).not.toContain(password);
    expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'queued-logins'))).toEqual([]);
  });

  describe('as a user with a password for sudo', () => {
    const inventoryOf = (tag: string) => readFileSync(join(fakes, `inventory-${tag}`), 'utf8');
    beforeEach(() => {
      connection = { ...connection, username: 'debian' };
      writeFileSync(join(fakes, 'sudo-asks'), '');
    });

    it('uses the password of the login when no other was entered, and erases it at the end', async () => {
      const id = await setUp(passwordLogin);
      expect(read(id)?.state).toBe('succeeded');
      expect(inventoryOf('base')).toContain(`"ansible_become_password": "${password}"`);
      expect(inventoryOf('docker')).not.toContain('ansible_become_password');
      const log = JSON.stringify(readJobLog(database, id, null));
      expect(log).toContain('The sudo password is kept until this job ends');
      expect(log).not.toContain(password);
      expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'queued-logins'))).toEqual([]);
    });

    it('keeps no password when sudo asks for none', async () => {
      rmSync(join(fakes, 'sudo-asks'));
      const id = await setUp(passwordLogin);
      expect(read(id)?.state).toBe('succeeded');
      expect(inventoryOf('base')).not.toContain('ansible_become_password');
      expect(JSON.stringify(readJobLog(database, id, null))).toContain('erased the password');
    });

    it('uses another password for sudo when one was entered', async () => {
      const id = await setUp({ ...passwordLogin, sudoPassword: 'another one' });
      expect(stateOf(id).preflight?.note).toContain('debian cannot use sudo with this password');
    });

    it('still asks for one after a login with a key', async () => {
      const id = await setUp({ method: 'fleet_key', keyType: 'ed25519', sudoPassword: null });
      expect(stateOf(id).preflight?.note).toContain('debian needs a password for sudo');
    });
  });

  it('says plainly that the password is wrong, and warns after two refusals', async () => {
    const wrong: Login = { method: 'password', password: 'wrong', sudoPassword: null };
    const id = await setUp(wrong);
    expect(stateOf(id).preflight).toEqual({
      state: 'failed',
      note: '127.0.0.1 refused the password for root. Check the user name and the password',
    });
    expect(lifecycle()).toBe('failed');
    expect(existsSync(join(fakes, 'tags'))).toBe(false);

    const again = { jobId: id, login: null, tryAnyway: false };
    expect(runJobAgain(database, again, options())).toMatchObject({ ok: false });
    expect(runJobAgain(database, { ...again, login: wrong }, options())).toMatchObject({ ok: true });
    await runNext();
    expect(runJobAgain(database, { ...again, login: passwordLogin }, options())).toMatchObject({ ok: false });
    expect(runJobAgain(database, { ...again, login: passwordLogin, tryAnyway: true }, options())).toMatchObject({
      ok: true,
    });
    await runNext();
    expect(read(id)?.state).toBe('succeeded');
  });

  it.each([
    ['nas', 'only with a temporary key'],
    ['pve', 'this setup no longer applies'],
  ])('is not run again when the main role is %s by now', async (code, problem) => {
    writeFileSync(join(fakes, 'fail-docker'), '');
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('failed');
    const { id: primaryRoleId } = database.select().from(role).where(eq(role.code, code)).get() ?? {};
    database.update(machine).set({ primaryRoleId }).where(eq(machine.id, machineId)).run();
    expect(runJobAgain(database, { jobId: id, login: passwordLogin, tryAnyway: true }, options())).toEqual({
      ok: false,
      problem: expect.stringContaining(problem) as string,
    });
    expect(read(id)?.state).toBe('failed');
  });

  it('goes on after a failed role without a new login', async () => {
    writeFileSync(join(fakes, 'fail-docker'), '');
    const id = await setUp({ method: 'fleet_key', keyType: 'ed25519', sudoPassword: null });
    expect(stateOf(id).docker).toEqual({ state: 'failed', note: 'Install: No space left' });
    expect(read(id)).toMatchObject({ state: 'failed', needsLogin: false });
    writeFileSync(join(fakes, 'tags'), '');
    writeFileSync(
      join(fakes, 'ansible-playbook'),
      '#!/bin/sh\necho "$4" >> "$(dirname "$0")/tags"\n' +
        'if [ "$4" = lockdown ]; then touch "$(dirname "$0")/armed"; fi\n' +
        `echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":0}}}'\n`,
    );
    expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options())).toEqual({
      ok: true,
      jobId: id,
    });
    await runNext();
    expect(read(id)?.state).toBe('succeeded');
    expect(tagsRun()).toEqual(['docker', 'audit', 'lockdown']);
  });

  it('skips the tailnet without a Tailscale client, and refuses a machine that is in use', async () => {
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined };
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    expect(stateOf(id)).toMatchObject({
      tailscale: { state: 'skipped' },
      verify_tailnet: { state: 'skipped' },
      lockdown: { state: 'skipped' },
    });
    expect(tagsRun()).not.toContain('lockdown');

    database.update(machine).set({ lifecycle: 'draft' }).run();
    writeFileSync(join(fakes, 'occupied'), '');
    expect(stateOf(await setUp(passwordLogin)).preflight?.note).toContain('port 80 is in use');
  });

  it('uses the login that the owner sends for a setup whose first step had succeeded', async () => {
    writeFileSync(join(fakes, 'fail-docker'), '');
    const id = await setUp(passwordLogin);
    database.update(sshAccess).set({ status: 'refused' }).run();
    expect(read(id)?.needsLogin).toBe(true);
    rmSync(join(fakes, 'fail-docker'));
    const again = { jobId: id, login: passwordLogin, tryAnyway: false };
    expect(runJobAgain(database, again, options())).toMatchObject({ ok: true });
    await runNext();
    expect(read(id)?.state).toBe('succeeded');
  });

  it('keeps the way in that works when a new one cannot be proven', async () => {
    writeFileSync(join(fakes, 'closed-100.64.0.9'), '');
    const id = await setUp(passwordLogin);
    expect(stateOf(id).verify_tailnet?.state).toBe('failed');
    const statuses = Object.fromEntries(
      database
        .select()
        .from(sshAccess)
        .all()
        .map(({ username, host, status }) => [`${username}@${host}`, status]),
    );
    expect(statuses).toEqual({
      'root@127.0.0.1': 'refused',
      'alex@127.0.0.1': 'working',
      'alex@100.64.0.9': 'refused',
    });
    rmSync(join(fakes, 'closed-100.64.0.9'));
    expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options())).toMatchObject({ ok: true });
    await runNext();
    expect(read(id)?.state).toBe('succeeded');
  });

  it('can go on after the worker stopped while it proved the login of the admin user', async () => {
    const started = await start(passwordLogin);
    if (!started.ok) throw new Error(started.problem);
    writeFileSync(join(fakes, 'slow-sudo -n true'), '');
    const stopping = new AbortController();
    const running = runNext(stopping.signal);
    // At the end of a line, because the script of the first login has the same words in the middle.
    await vi.waitFor(() => expect(readFileSync(join(fakes, 'ssh.log'), 'utf8')).toMatch(/ sudo -n true$/m), 5000);
    stopping.abort();
    await running;
    expect(read(started.jobId)).toMatchObject({ state: 'interrupted', needsLogin: false });
    rmSync(join(fakes, 'slow-sudo -n true'));
    ports.probe.mockResolvedValueOnce('open');
    runJobAgain(database, { jobId: started.jobId, login: null, tryAnyway: false }, options());
    await runNext();
    expect(read(started.jobId)?.state).toBe('succeeded');
  });

  describe('a setup that ends while the SSH server is being secured', () => {
    const wayOf = (username: string) =>
      database
        .select()
        .from(sshAccess)
        .all()
        .find((way) => way.username === username);
    const answerOnce = (firstPort: PortAnswer, adminPort: PortAnswer) =>
      ports.probe.mockResolvedValueOnce(firstPort).mockResolvedValueOnce(adminPort);
    const continueSetup = async (jobId: string) => {
      const again = runJobAgain(database, { jobId, login: null, tryAnyway: false }, options());
      expect(again).toMatchObject({ ok: true });
      await runNext();
    };

    it('goes on as the admin user, without a refused login, after root was closed', async () => {
      const started = await start(passwordLogin);
      if (!started.ok) throw new Error(started.problem);
      writeFileSync(join(fakes, 'cut-off-sshd'), '');
      const stopping = new AbortController();
      const running = runNext(stopping.signal);
      await vi.waitFor(() => expect(existsSync(join(fakes, 'closed-root'))).toBe(true), 5000);
      stopping.abort();
      await running;
      expect(read(started.jobId)).toMatchObject({ state: 'interrupted', needsLogin: false });
      expect(wayOf(adminUser)).toMatchObject({ port: fleetSshPort, status: 'unreachable' });

      answerOnce('open', 'open');
      await continueSetup(started.jobId);
      expect(read(started.jobId)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
      expect(userOf('sshd')).toBe(adminUser);
      expect(wayOf('root')?.status).toBe('refused');
    });

    /** Makes the role stop with this message before it changes anything. Returns what ends that. */
    function failLoginOfSshd(message: string) {
      const failure = `{"_event":"v2_runner_on_unreachable","task":{"name":"Log in"},"hosts":{"atlas":{"msg":"${message}"}}}`;
      const program = join(fakes, 'ansible-playbook');
      const original = readFileSync(program, 'utf8');
      writeFileSync(
        program,
        original.replace('echo "$4"', `if [ "$4" = sshd ]; then echo '${failure}'; exit 4; fi\necho "$4"`),
      );
      return () => writeFileSync(program, original);
    }
    const userOf = (tag: string) =>
      /"ansible_user": "([^"]+)"/.exec(readFileSync(join(fakes, `inventory-${tag}`), 'utf8'))?.[1];

    it('goes on as root when root was not closed yet', async () => {
      writeFileSync(join(fakes, 'fail-sshd'), '');
      const id = await setUp(passwordLogin);
      expect(read(id)).toMatchObject({ state: 'failed', needsLogin: false });
      rmSync(join(fakes, 'fail-sshd'));
      answerOnce('open', 'refused');
      await continueSetup(id);
      expect(userOf('sshd')).toBe('root');
      expect(read(id)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
    });

    it('goes on as root when the connection was lost before root was closed', async () => {
      const repair = failLoginOfSshd('Connection timed out');
      const id = await setUp(passwordLogin);
      expect(wayOf('root')?.status).toBe('unreachable');
      expect(wayOf(adminUser)?.status).toBe('unreachable');
      repair();
      answerOnce('open', 'refused');
      await continueSetup(id);
      expect(userOf('user')).toBe('root');
      expect(userOf('sshd')).toBe('root');
      expect(read(id)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
    });

    it('names a full disk instead of a lost connection, and does not call the login broken', async () => {
      const repair = failLoginOfSshd('Failed to create temporary directory. mkdir: No space left on device');
      const id = await setUp(passwordLogin);
      expect(read(id)?.steps.find(({ state }) => state === 'failed')?.note).toMatch(/^The disk of the machine is full/);
      expect(wayOf('root')?.status).not.toBe('unreachable');
      repair();
    });

    it('waits for the port when it is refused and root is closed, and keeps the login', async () => {
      writeFileSync(join(fakes, 'fail-sshd'), '');
      const id = await setUp(passwordLogin);
      rmSync(join(fakes, 'fail-sshd'));
      database.update(sshAccess).set({ status: 'refused' }).where(eq(sshAccess.username, 'root')).run();
      ports.probe.mockResolvedValueOnce('refused');
      ports.wait.mockResolvedValueOnce(undefined);
      await continueSetup(id);
      expect(userOf('user')).toBe(adminUser);
      expect(read(id)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
    });

    it.each([
      ['open', 'silent'],
      ['refused', 'refused'],
      ['silent', 'refused'],
    ] as const)('waits when port 22 is %s and 5822 is %s, because root can be closed', async (firstPort, adminPort) => {
      writeFileSync(join(fakes, 'fail-sshd'), '');
      const id = await setUp(passwordLogin);
      rmSync(join(fakes, 'fail-sshd'));
      answerOnce(firstPort, adminPort);
      ports.wait.mockResolvedValueOnce(undefined);
      await continueSetup(id);
      expect(ports.wait).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ port: fleetSshPort }));
      expect(userOf('user')).toBe(adminUser);
      expect(read(id)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
    });

    it('keeps the login as the admin user when root is refused because it is closed', async () => {
      answerOnce('open', 'open');
      failLoginOfSshd('Permission denied');
      const id = await setUp(passwordLogin);
      expect(wayOf('root')?.status).toBe('refused');
      expect(wayOf(adminUser)?.status).toBe('unreachable');
      expect(read(id)).toMatchObject({ state: 'failed', needsLogin: false });
    });

    it('keeps the login as the admin user when no port answers after a refusal', async () => {
      answerOnce('refused', 'refused');
      failLoginOfSshd('Permission denied');
      const id = await setUp(passwordLogin);
      expect(wayOf(adminUser)?.status).toBe('unreachable');
      expect(read(id)).toMatchObject({ state: 'failed', needsLogin: false });
    });

    it('asks for a login when the machine refuses the admin user and stays as it was', async () => {
      answerOnce('open', 'refused');
      failLoginOfSshd('Permission denied');
      const id = await setUp(passwordLogin);
      expect(stateOf(id).users?.note).toContain('Permission denied');
      expect(wayOf(adminUser)?.status).toBe('untested');
      expect(read(id)).toMatchObject({ state: 'failed', needsLogin: true });
    });
  });

  it('waits for space to save that root is closed and how to log in now', async () => {
    const started = await start(passwordLogin);
    if (!started.ok) throw new Error(started.problem);
    let hasSpace = false;
    let refusals = 0;
    database.$client.function('check_space', () => {
      if (hasSpace) return null;
      refusals += 1;
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
    database.$client.exec(
      `create trigger full_disk before update on ssh_access when new.status = 'refused' begin select check_space(); end`,
    );
    const running = runNext();
    await vi.waitFor(() => expect(refusals).toBeGreaterThan(0), 5000);
    expect(stateOf(started.jobId).users).toEqual({ state: 'running', note: null });
    hasSpace = true;
    await running;
    expect(read(started.jobId)?.state).toBe('succeeded');
    const ways = database.select().from(sshAccess).all();
    expect(ways.find(({ username }) => username === 'root')?.status).toBe('refused');
    // The last steps have closed the public way, which leaves the one over the tailnet.
    const adminWays = ways.filter(({ username, port }) => username === adminUser && port === 5822);
    expect(adminWays.find(({ host }) => host === '127.0.0.1')?.status).toBe('unreachable');
    expect(adminWays.find(({ host }) => host === '100.64.0.9')?.status).toBe('working');
  });

  describe('an active machine', () => {
    const problem = () => readMachineAccess(database, machineId, settings)?.problem;
    const setStatus = (host: string, status: SshAccessStatus) =>
      database
        .update(sshAccess)
        .set({ status })
        .where(and(eq(sshAccess.host, host), eq(sshAccess.username, adminUser)))
        .run();

    it.each(['unreachable', 'host_key_changed'] as const)(
      'starts from the beginning once its last setup failed and the login over the tailnet is %s',
      async (status) => {
        const id = await setUp(passwordLogin);
        // A machine with public SSH still open, where the other login only looks as if it works.
        setStatus('127.0.0.1', 'working');
        setStatus('100.64.0.9', status);
        expect(problem()).toContain('already set up');
        database.update(job).set({ status: 'failed' }).where(eq(job.id, id)).run();
        expect(problem()).toBeNull();
      },
    );

    it('does not start from the beginning when only an old address of the tailnet does not answer', async () => {
      const id = await setUp(passwordLogin);
      const current = database.select().from(sshAccess).where(eq(sshAccess.host, '100.64.0.9')).get();
      if (!current) throw new Error('The setup saved no login over the tailnet');
      database
        .insert(sshAccess)
        .values({ ...current, id: 'old-address', host: '100.64.0.8', status: 'unreachable' })
        .run();
      database.update(job).set({ status: 'failed' }).where(eq(job.id, id)).run();
      expect(problem()).toContain('already set up');
    });

    it('starts from the beginning when no login works any more', async () => {
      await setUp(passwordLogin);
      database.update(sshAccess).set({ status: 'unreachable' }).run();
      expect(problem()).toBeNull();
    });

    it('does not start from the beginning when only the closed public login does not answer', async () => {
      const id = await setUp(passwordLogin);
      setStatus('127.0.0.1', 'unreachable');
      database.update(job).set({ status: 'failed' }).where(eq(job.id, id)).run();
      expect(problem()).toContain('already set up');
    });
  });

  it('remembers a changed fingerprint until the owner starts a setup that accepts it', async () => {
    writeFileSync(join(fakes, 'occupied'), '');
    const id = await setUp(passwordLogin);
    const readWays = () => readMachineAccess(database, machineId, settings)?.ways ?? [];
    const old = readWays()[0]?.fingerprint ?? '';
    writeFileSync(join(fakes, 'ssh-keyscan'), '#!/bin/sh\necho "192.0.2.10 ssh-ed25519 AAAAother"\n');
    const readAgain = async (username: string) => {
      startHostKeyReading(database, { machineId, connection: { ...connection, username } }, options());
      await runNext();
      return readWays().find((way) => way.username === username);
    };
    const changed = { status: 'host_key_changed', previous: { fingerprint: old, elsewhere: null } };
    const [first, second] = [await readAgain('root'), await readAgain('root')];
    expect(first).toMatchObject(changed);
    expect(second).toEqual(first);
    expect(first?.fingerprint).not.toBe(old);
    expect(await readAgain('ubuntu')).toMatchObject(changed);
    expect(database.select().from(sshAccess).all()[0]?.hostKey).toContain('AAAAC3NzaC1lZDI1NTE5AAAAIExample');

    const setup = { machineId, connection, login: passwordLogin, tryAnyway: false };
    expect(startSetup(database, { ...setup, fingerprint: old }, options())).toMatchObject({ ok: false });
    rmSync(join(fakes, 'occupied'));
    const fingerprint = first?.fingerprint ?? '';
    expect(startSetup(database, { ...setup, fingerprint }, options())).toMatchObject({ ok: true });
    await runNext();
    expect(readWays().map(({ previous }) => previous)).toEqual([null, null, null]);

    // The first setup had confirmed the old one.
    writeFileSync(join(fakes, 'ssh.log'), '');
    runJobAgain(database, { jobId: id, login: passwordLogin, tryAnyway: false }, options());
    await runNext();
    expect(stateOf(id).preflight?.note).toContain('You confirmed a different fingerprint');
    expect(readFileSync(join(fakes, 'ssh.log'), 'utf8')).toBe('');
  });

  describe('comparing the fingerprint of an address', () => {
    const strangerAddress = '203.0.113.5';
    const otherAddress = '203.0.113.6';
    const ownKey = 'ssh-ed25519 AAAAown';
    const strangerKey = 'ssh-ed25519 AAAAstranger';
    const newKey = 'ssh-ed25519 AAAAnew';
    let answers: Record<string, string>;

    beforeEach(() => {
      ports.wait.mockResolvedValue(undefined);
      onTestFinished(() => void ports.wait.mockReset().mockImplementation(ports.realWait));
      answers = { '127.0.0.1': ownKey, [strangerAddress]: strangerKey, [otherAddress]: ownKey };
    });

    const addAddress = (address: string) =>
      database
        .insert(machineAddress)
        .values({
          machineId,
          address,
          family: 'ipv4',
          scope: 'public',
          source: 'entered',
          firstSeenAt: new Date(),
          lastSeenAt: new Date(),
        })
        .returning()
        .get().id;
    const connectionTo = (address: string) => ({ addressId: addAddress(address), port: 22, username: 'root' });

    async function readAt(target: typeof connection) {
      const [host = ''] = database
        .select()
        .from(machineAddress)
        .where(eq(machineAddress.id, target.addressId))
        .all()
        .map(({ address }) => address);
      writeFileSync(join(fakes, 'ssh-keyscan'), `#!/bin/sh\necho "${host} ${answers[host] ?? ''}"\n`);
      expect(startHostKeyReading(database, { machineId, connection: target }, options())).toMatchObject({ ok: true });
      await runNext();
      const way = readMachineAccess(database, machineId, settings)?.ways.find(
        ({ host: wayHost, port, username }) => wayHost === host && port === target.port && username === target.username,
      );
      if (!way) throw new Error('The way is not listed');
      return way;
    }
    async function logInAt(target: typeof connection, given = password) {
      const { fingerprint } = await readAt(target);
      const input = { machineId, connection: target, fingerprint: fingerprint ?? '', tryAnyway: true };
      const login = { ...passwordLogin, password: given };
      const result = startLoginTest(database, { ...input, login }, options());
      if (!result.ok) throw new Error(result.problem);
      await runNext();
      return read(result.jobId)?.state;
    }

    const firstUse = { status: 'untested', previous: null, hasWorked: false };

    it('shows a key for the first time without an alarm', async () => {
      expect(await readAt(connection)).toMatchObject({ ...firstUse, fingerprint: fingerprintOf(ownKey) });
    });

    it('raises no alarm for the corrected address after a mistyped one', async () => {
      const mistyped = connectionTo(strangerAddress);
      expect(await readAt(mistyped)).toMatchObject(firstUse);
      expect(await readAt(connection)).toMatchObject({ ...firstUse, fingerprint: fingerprintOf(ownKey) });
    });

    it('raises no alarm for the corrected address when the stranger had refused the login', async () => {
      const mistyped = connectionTo(strangerAddress);
      expect(await logInAt(mistyped, 'wrong')).toBe('failed');
      expect(await readAt(connection)).toMatchObject(firstUse);
    });

    it('raises an alarm for another key at an address where a login has worked, however often it is read', async () => {
      expect(await logInAt(connection)).toBe('succeeded');
      expect(await readAt(connection)).toMatchObject({ previous: null, hasWorked: true });
      answers['127.0.0.1'] = newKey;
      const alarm = {
        status: 'host_key_changed',
        fingerprint: fingerprintOf(newKey),
        previous: { fingerprint: fingerprintOf(ownKey), elsewhere: null },
        hasWorked: false,
      };
      expect(await readAt(connection)).toMatchObject(alarm);
      expect(await readAt(connection)).toMatchObject(alarm);
      expect(await readAt({ ...connection, username: 'debian' })).toMatchObject(alarm);
    });

    it('raises an alarm for another key at the same address before any login too', async () => {
      await readAt(connection);
      answers['127.0.0.1'] = newKey;
      const previous = { fingerprint: fingerprintOf(ownKey), elsewhere: null };
      expect(await readAt(connection)).toMatchObject({ previous });
      expect(await readAt(connection)).toMatchObject({ previous });
    });

    it('knows the key of the machine at a new address', async () => {
      await logInAt(connection);
      expect(await readAt(connectionTo(otherAddress))).toMatchObject({ previous: null, hasWorked: true });
    });

    it('raises an alarm for another key at a new address, and says where the known one is from', async () => {
      await logInAt(connection);
      const target = connectionTo(strangerAddress);
      const alarm = {
        status: 'host_key_changed',
        fingerprint: fingerprintOf(strangerKey),
        previous: {
          fingerprint: fingerprintOf(ownKey),
          elsewhere: { host: '127.0.0.1', port: connection.port },
        },
      };
      expect(await readAt(target)).toMatchObject(alarm);
      expect(await readAt(target)).toMatchObject(alarm);
      // Accepting it is not enough. A login has to work with it.
      expect(await logInAt(target, 'wrong')).toBe('failed');
      expect(await readAt(target)).toMatchObject(alarm);
      expect(await logInAt(target)).toBe('succeeded');
      expect(await readAt(target)).toMatchObject({ previous: null, hasWorked: true });
    });

    it('raises an alarm at a mistyped address that was read before the login at the right one', async () => {
      const mistyped = connectionTo(strangerAddress);
      await readAt(mistyped);
      await logInAt(connection);
      expect(await readAt(mistyped)).toMatchObject({ previous: { fingerprint: fingerprintOf(ownKey) } });
    });

    it('still knows the key when only the login of the admin user is left', async () => {
      connection = { ...connection, port: fleetSshPort };
      const { id } = saveAccess(
        database,
        { machineId, host: '127.0.0.1', port: fleetSshPort, username: adminUser },
        { method: 'fleet_key', status: 'working', hostKey: ownKey },
      );
      const parameters = { accessId: id, fingerprint: fingerprintOf(ownKey) };
      const setup = database
        .insert(job)
        .values({ type: 'set_up_machine', machineId, status: 'failed', parameters })
        .returning()
        .get();
      database.insert(jobStep).values({ jobId: setup.id, key: 'preflight', order: 0, status: 'succeeded' }).run();
      setAccessStatus(database, id, 'host_key_changed');
      answers['127.0.0.1'] = newKey;
      const target = { ...connection, username: adminUser };
      const alarm = { previous: { fingerprint: fingerprintOf(ownKey), elsewhere: null } };
      expect(await readAt(target)).toMatchObject(alarm);
      expect(await readAt(target)).toMatchObject(alarm);
    });

    it('knows the key of a login that worked when the check of the machine after it failed', async () => {
      writeFileSync(join(fakes, 'occupied'), '');
      expect(await logInAt(connection)).toBe('failed');
      expect(await readAt(connection)).toMatchObject({ previous: null, hasWorked: true });
      expect(await readAt(connectionTo(strangerAddress))).toMatchObject({
        previous: { fingerprint: fingerprintOf(ownKey) },
      });
    });

    it('keeps comparing with the proven key after the login with an accepted one was refused', async () => {
      await logInAt(connection);
      answers['127.0.0.1'] = newKey;
      expect(await logInAt(connection, 'wrong')).toBe('failed');
      const previous = { fingerprint: fingerprintOf(ownKey), elsewhere: null };
      expect(await readAt(connection)).toMatchObject({ previous });
      expect(await readAt(connectionTo(strangerAddress))).toMatchObject({
        previous: { ...previous, elsewhere: { host: '127.0.0.1', port: connection.port } },
      });
      answers['127.0.0.1'] = ownKey;
      expect(await readAt(connection)).toMatchObject({ previous: null, fingerprint: fingerprintOf(ownKey) });
    });

    it('keeps the proof when a setup fails and its next run is refused', async () => {
      writeFileSync(join(fakes, 'fail-base'), '');
      const { fingerprint } = await readAt(connection);
      const input = { machineId, connection, fingerprint: fingerprint ?? '', login: passwordLogin, tryAnyway: true };
      const setup = startSetup(database, input, options());
      if (!setup.ok) throw new Error(setup.problem);
      await runNext();
      const login = { ...passwordLogin, password: 'wrong' };
      expect(runJobAgain(database, { jobId: setup.jobId, login, tryAnyway: true }, options())).toMatchObject({
        ok: true,
      });
      await runNext();
      expect(stateOf(setup.jobId).preflight?.state).toBe('failed');
      expect(await readAt(connectionTo(strangerAddress))).toMatchObject({
        previous: { fingerprint: fingerprintOf(ownKey) },
      });
    });

    it('still knows the key when a new setup has removed the way that proved it', async () => {
      await logInAt(connection);
      const target = connectionTo(strangerAddress);
      const { fingerprint } = await readAt(target);
      const login = { ...passwordLogin, password: 'wrong' };
      const input = { machineId, connection: target, fingerprint: fingerprint ?? '', login, tryAnyway: true };
      expect(startSetup(database, input, options())).toMatchObject({ ok: true });
      await runNext();
      expect(await readAt(target)).toMatchObject({
        previous: { fingerprint: fingerprintOf(ownKey), elsewhere: 'forgotten' },
      });
    });

    it('compares a new address with the last login after a new installation', async () => {
      await logInAt(connection);
      const second = connectionTo(strangerAddress);
      answers = { '127.0.0.1': newKey, [strangerAddress]: newKey, [otherAddress]: newKey };
      expect(await logInAt(second)).toBe('succeeded');
      expect(await readAt(connection)).toMatchObject({ previous: { fingerprint: fingerprintOf(ownKey) } });
      expect(await readAt(connectionTo(otherAddress))).toMatchObject({ previous: null, hasWorked: true });
    });

    it('knows the key of a way that works, without a job that proves it', async () => {
      const way = { machineId, host: '127.0.0.1', port: fleetSshPort, username: adminUser };
      saveAccess(database, way, { method: 'fleet_key', status: 'working', hostKey: ownKey });
      expect(await readAt(connectionTo(otherAddress))).toMatchObject({ previous: null, hasWorked: true });
      expect(await readAt(connectionTo(strangerAddress))).toMatchObject({
        previous: { fingerprint: fingerprintOf(ownKey), elsewhere: { host: '127.0.0.1', port: fleetSshPort } },
      });
    });

    it('forgets the other key when a reading runs again and the known one is back', async () => {
      await logInAt(connection);
      answers['127.0.0.1'] = newKey;
      await readAt(connection);
      const reading = database.select().from(job).where(eq(job.type, 'read_host_key')).all().at(-1);
      writeFileSync(join(fakes, 'ssh-keyscan'), `#!/bin/sh\necho "127.0.0.1 ${ownKey}"\n`);
      runJobAgain(database, { jobId: reading?.id ?? '', login: null, tryAnyway: false }, options());
      await runNext();
      expect(readMachineAccess(database, machineId, settings)?.ways).toMatchObject([
        { fingerprint: fingerprintOf(ownKey), previous: null },
      ]);
    });

    it('takes no proof from an old test that runs again without a login', async () => {
      await logInAt(connection);
      const old = database.select().from(job).where(eq(job.type, 'test_login')).get();
      answers = { '127.0.0.1': newKey, [otherAddress]: newKey, [strangerAddress]: ownKey };
      expect(await logInAt(connection)).toBe('succeeded');
      const again = runJobAgain(database, { jobId: old?.id ?? '', login: passwordLogin, tryAnyway: true }, options());
      await runNext();
      expect(again.ok && stateOf(again.jobId).test_login?.note).toContain('You confirmed a different fingerprint');
      expect(await readAt(connectionTo(otherAddress))).toMatchObject({ previous: null });
      expect(await readAt(connectionTo(strangerAddress))).toMatchObject({
        previous: { fingerprint: fingerprintOf(newKey) },
      });
    });

    it('takes no proof from a program that failed before it had logged in', async () => {
      writeFileSync(join(fakes, 'sshpass'), '#!/bin/sh\nexit 3\n');
      expect(await logInAt(connectionTo(strangerAddress))).toBe('failed');
      expect(await readAt(connection)).toMatchObject(firstUse);
    });

    it('raises no alarm for what an older version copied from a mistyped address', async () => {
      const mistyped = connectionTo(strangerAddress);
      await readAt(mistyped);
      const { id: accessId } = saveAccess(
        database,
        { machineId, host: '127.0.0.1', port: connection.port, username: 'root' },
        { method: 'fleet_key', status: 'host_key_changed', hostKey: strangerKey },
      );
      database
        .insert(job)
        .values({
          type: 'read_host_key',
          machineId,
          status: 'succeeded',
          finishedAt: new Date(),
          parameters: { accessId, changedHostKey: ownKey },
        })
        .run();
      const shown = { fingerprint: fingerprintOf(ownKey), previous: null };
      expect(readMachineAccess(database, machineId, settings)?.ways).toContainEqual(expect.objectContaining(shown));
      expect(await readAt(connection)).toMatchObject(shown);
      expect(await logInAt(connection)).toBe('succeeded');
    });
  });

  it('shows the public key that belongs to the private one after the database was replaced', async () => {
    const [before] = database.select().from(fleetKey).where(eq(fleetKey.type, 'ed25519')).all();
    database
      .update(fleetKey)
      .set({ publicKey: 'ssh-ed25519 AAAAold fleet', fingerprint: 'SHA256:old' })
      .where(eq(fleetKey.id, before?.id ?? ''))
      .run();
    await makeMissingFleetKeys(database, settings);
    await makeMissingFleetKeys(database, settings);
    expect(readMachineAccess(database, machineId, settings)?.publicKeys?.ed25519).toBe(before?.publicKey);
    expect(database.select().from(fleetKey).all()).toHaveLength(3);
  });

  it.each([false, true])(
    'takes its key away from root at the end, and a failure (%s) does not cost the setup',
    async (fails) => {
      const [own] = database.select().from(fleetKey).all();
      const keyOf = (fingerprint: string) => ({ type: 'ssh-ed25519', fingerprint, comment: '', options: [] });
      const fileOf = (user: string, path: string) => ({
        user,
        path,
        keys: [keyOf(own?.fingerprint ?? ''), keyOf('SHA256:of-the-owner')],
        invalid_lines: [],
      });
      const files = [
        fileOf('root', '/root/.ssh/authorized_keys'),
        fileOf(adminUser, '/home/alex/.ssh/authorized_keys'),
      ];
      for (const name of ['audit-before.json', 'audit-joined.json']) {
        const audit = JSON.parse(readFileSync(join(fakes, name), 'utf8')) as { sections: { ssh: object } };
        Object.assign(audit.sections.ssh, { authorized_keys: { status: 'known', value: files } });
        writeFileSync(join(fakes, name), JSON.stringify(audit));
      }
      if (fails) writeFileSync(join(fakes, 'fail-remove_access'), '');
      ports.probe.mockImplementation((host: string) => Promise.resolve(host === '100.64.0.9' ? 'open' : 'silent'));
      const id = await setUp(passwordLogin);
      expect(read(id)?.state).toBe('succeeded');
      const inventory = readFileSync(join(fakes, 'inventory-remove_access'), 'utf8');
      expect(inventory).toContain(`"fingerprints": ["${own?.fingerprint}"]`);
      expect(inventory).toContain('"path": "/root/.ssh/authorized_keys"');
      expect(inventory).toContain('"ansible_user": "alex"');
      expect(existsSync(join(fakes, 'key-armed'))).toBe(false);
      const output = database.select().from(jobStep).where(eq(jobStep.key, 'finalize')).get()?.output;
      const problem = "Fleet's setup key may still be there";
      expect(output?.includes(problem)).toBe(fails);
      // The page of the job shows the note of a step that succeeded as a warning.
      expect(stateOf(id)).toMatchObject({
        finalize: {
          state: 'succeeded',
          note: expect.stringContaining(fails ? problem : 'that Fleet did not create') as string,
        },
      });
    },
  );

  it('fills in specs, addresses, the tailnet name and the names in DNS with nothing typed', async () => {
    const porkbun = await startFakePorkbun();
    onTestFinished(() => porkbun.stop());
    settings = { ...settings, FLEET_PORKBUN_ADDRESS: porkbun.address };
    await savePorkbunKeys(database, settings, exampleKeys, actor);
    database.update(machineAddress).set({ isPrimary: false }).run();
    const known = (value: unknown) => ({ status: 'known', value });
    const audit = JSON.parse(readFileSync('tests/recorded/fleetAudit/debian-13.json', 'utf8')) as {
      sections: { network: Record<string, unknown>; tailscale?: unknown };
    };
    Object.assign(audit.sections, closedSsh);
    const inAudit = (address: string, scope: string) => ({
      address,
      scope,
      family: 'ipv4',
      interface: 'eth0',
      prefix_length: 24,
    });
    audit.sections.network.addresses = known([inAudit('192.0.2.10', 'public'), inAudit('100.64.0.9', 'tailnet')]);
    audit.sections.network.outgoing = known({ ipv4: '192.0.2.10', ipv6: null });
    audit.sections.tailscale = { name: known({ full_name: 'atlas.example.ts.net' }) };
    writeFileSync(join(fakes, 'audit.json'), JSON.stringify(audit));

    const id = await setUp(passwordLogin);
    expect(stateOf(id)).toMatchObject({ dns: { state: 'succeeded' }, facts: { state: 'succeeded' } });
    expect(database.select().from(machine).get()).toMatchObject({
      specsSource: 'detected',
      tailnetName: 'atlas.example.ts.net',
      os: expect.stringContaining('Debian') as string,
    });
    const active = database.select().from(machineAddress).where(eq(machineAddress.status, 'active')).all();
    expect(Object.fromEntries(active.map(({ address, isPrimary }) => [address, isPrimary]))).toEqual({
      '100.64.0.9': true,
      '192.0.2.10': true,
    });
    expect(porkbun.records).toMatchObject([{ type: 'A', name: 'atlas.example.dev', content: '192.0.2.10' }]);
  });

  it('takes what is there at the end of the first setup for expected, and nothing at the end of a later one', async () => {
    const audit = JSON.parse(readFileSync('tests/recorded/fleetAudit/machine-after-setup.json', 'utf8')) as {
      sections: { accounts: { login_users: { value: object[] } } };
    };
    // The addresses of the recording answer nobody.
    const { network } = (JSON.parse(auditWith([ownAddress, joinedAddress])) as { sections: { network: unknown } })
      .sections;
    const save = () =>
      writeFileSync(
        join(fakes, 'audit-joined.json'),
        JSON.stringify({ ...audit, sections: { ...audit.sections, ...closedSsh, network } }),
      );
    save();
    ports.wait.mockResolvedValue(undefined);
    onTestFinished(() => void ports.wait.mockReset().mockImplementation(ports.realWait));
    const id = await setUp(passwordLogin);
    expect(stateOf(id)).toMatchObject({ finalize: { state: 'succeeded' } });
    const expected = () =>
      database
        .select()
        .from(expectedState)
        .all()
        .find(({ checkKey }) => checkKey === 'accounts_logins');
    expect(expected()).toMatchObject({ setBy: 'setup', machineId });
    expect(JSON.stringify(expected()?.expected)).toContain('alex');

    audit.sections.accounts.login_users.value.push({
      name: 'mallory',
      user_id: 1001,
      group_id: 1001,
      home: '/home/mallory',
      shell: '/bin/bash',
      password: 'set',
    });
    save();
    const again = runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
    if (!again.ok) throw new Error(again.problem);
    await runNext();
    expect(read(again.jobId)?.state).toBe('succeeded');
    expect(JSON.stringify(expected()?.expected)).not.toContain('mallory');
  });

  it('ends the first setup also when the machine cannot be read for the expected state', async () => {
    const id = await setUp(passwordLogin);
    expect(stateOf(id)).toMatchObject({ finalize: { state: 'succeeded' } });
    expect(lifecycle()).toBe('active');
  });

  describe('at home', () => {
    const inventoryOf = (tag: string) => readFileSync(join(fakes, `inventory-${tag}`), 'utf8');
    const writeAudit = (addresses: string[], isLockedDown = false) => {
      const known = (value: unknown) => ({ status: 'known', value });
      const value = addresses.map((address) => ({
        address,
        scope: 'private',
        family: 'ipv4',
        interface: 'eth0',
        prefix_length: 24,
      }));
      const lockdown = known({ locked_down: isLockedDown, confirmed_at: null });
      const sections = { ...closedSsh, network: { addresses: known(value) }, recovery: { lockdown } };
      writeFileSync(join(fakes, 'audit.json'), JSON.stringify({ schema_version: 1, sections }));
    };
    beforeEach(() => {
      database.update(machine).set({ hosting: 'home' }).run();
    });

    it('tells every role the network that it has found on the machine', async () => {
      writeAudit(['192.168.1.77']);
      expect(read(await setUp(passwordLogin))?.state).toBe('succeeded');
      for (const tag of ['base', 'firewall', 'docker']) {
        expect(inventoryOf(tag)).toMatch(/"fleet_home_network": "192\.168\.1\.0\/24"/);
      }
    });

    it('keeps the rule on a machine that is locked down while the network is not known', async () => {
      writeAudit([], true);
      const id = await setUp(passwordLogin);
      expect(stateOf(id).base).toMatchObject({
        state: 'failed',
        note: expect.stringContaining('does not know the home network') as string,
      });
      expect(existsSync(join(fakes, 'tags'))).toBe(false);
    });

    it('sets up a new one whose network it cannot tell, because SSH stays open there', async () => {
      writeAudit([]);
      expect(read(await setUp(passwordLogin))?.state).toBe('succeeded');
      expect(inventoryOf('firewall')).toMatch(/"fleet_home_network": ""/);
    });
  });

  it('stops with the problem when a name in DNS belongs to something else', async () => {
    const porkbun = await startFakePorkbun();
    onTestFinished(() => porkbun.stop());
    settings = { ...settings, FLEET_PORKBUN_ADDRESS: porkbun.address };
    await savePorkbunKeys(database, settings, exampleKeys, actor);
    porkbun.records.push({ id: '1', type: 'A', name: 'atlas.example.dev', content: '192.0.2.99', ttl: '600' });
    const id = await setUp(passwordLogin);
    expect(stateOf(id).dns).toMatchObject({ state: 'failed', note: expect.stringContaining('192.0.2.99') as string });
    expect(porkbun.records).toHaveLength(1);
  });

  it('makes the names that the review showed, and stops when a record got in the way since then', async () => {
    const porkbun = await startFakePorkbun();
    onTestFinished(() => porkbun.stop());
    settings = { ...settings, FLEET_PORKBUN_ADDRESS: porkbun.address };
    await savePorkbunKeys(database, settings, exampleKeys, actor);
    database.update(machine).set({ identifier: 'app01.nyc', sequence: 1 }).run();
    const preview = () => previewMachineNames(database, settings, { machineId, newIdentifier: null });
    const shown = await preview();
    const planned = shown.state === 'planned' ? shown.records : [];
    expect(planned.map(({ outcome }) => outcome)).toEqual(['create', 'create']);
    const id = await setUp(passwordLogin);
    expect(stateOf(id).dns).toMatchObject({ state: 'succeeded' });
    expect(porkbun.records.map(({ type, name, content }) => ({ type, name, wanted: content }))).toEqual(
      planned.map(({ type, name, wanted }) => ({ type, name, wanted })),
    );

    database.update(machine).set({ identifier: 'app02.nyc', sequence: 2 }).run();
    database.transaction((transaction) => queueNamesUpdate(transaction, machineId, options()));
    expect(await preview()).toMatchObject({
      records: [{ outcome: 'stay' }, { outcome: 'create' }, { outcome: 'remove' }],
    });
    const inTheWay = { id: '1', type: 'A', name: 'app02.nyc.example.dev', content: '192.0.2.99', ttl: '600' };
    porkbun.records.push(inTheWay);
    const before = structuredClone(porkbun.records);
    await runNext();
    const update = database.select().from(job).where(eq(job.type, 'update_names')).get()?.id ?? '';
    expect(read(update)).toMatchObject({ state: 'failed', needsLogin: false });
    expect(stateOf(update).dns?.note).toContain('192.0.2.99');
    expect(porkbun.records).toEqual(before);

    porkbun.records.pop();
    expect(runJobAgain(database, { jobId: update, login: null, tryAnyway: false }, options())).toMatchObject({
      ok: true,
    });
    await runNext();
    expect(read(update)?.state).toBe('succeeded');
    expect(porkbun.records.map(({ name }) => name)).toEqual(['atlas.example.dev', 'app02.nyc.example.dev']);
  });

  it('stops before the first change when it cannot find out what the machine is', async () => {
    writeFileSync(join(fakes, 'audit.json'), 'python3: not found');
    const id = await setUp(passwordLogin);
    expect(stateOf(id).preflight?.note).toContain('fleet-audit returned nothing');
    expect(existsSync(join(fakes, 'tags'))).toBe(false);
  });

  it.each([true, false])('skips exactly what the plan says, with a Tailscale client: %s', async (hasClient) => {
    if (!hasClient) settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined };
    const plan = readSetupPlan(database, machineId, settings);
    const planned = plan?.steps.map(({ key, skipped }) => [key, skipped]);
    const id = await setUp(passwordLogin);
    expect(read(id)?.steps.map(({ key, state, note }) => [key, state === 'skipped' ? note : null])).toEqual(planned);
  });

  describe('the test of a login', () => {
    async function test(login: Login) {
      const fingerprint = await readFingerprint();
      const input = { machineId, connection, fingerprint, login, tryAnyway: true };
      const result = startLoginTest(database, input, options());
      if (!result.ok) throw new Error(result.problem);
      await runNext();
      return result.jobId;
    }
    const access = () => database.select().from(sshAccess).get();

    it('changes nothing on the machine and leaves the setup possible', async () => {
      const id = await test(passwordLogin);
      expect(read(id)).toMatchObject({ state: 'succeeded', failureReason: null, needsLogin: true });
      expect(existsSync(join(fakes, 'added-key'))).toBe(false);
      expect(existsSync(join(fakes, 'tags'))).toBe(false);
      expect(lifecycle()).toBe('draft');
      expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'queued-logins'))).toEqual([]);
      expect(read(await setUp(passwordLogin))?.state).toBe('succeeded');
    });

    it('tries the password of the login for sudo too', async () => {
      connection = { ...connection, username: 'debian' };
      writeFileSync(join(fakes, 'sudo-asks'), '');
      expect(read(await test(passwordLogin))?.state).toBe('succeeded');
    });

    it('gives a reason for a refused password, and forgets it when it runs again', async () => {
      const id = await test({ ...passwordLogin, password: 'wrong' });
      expect(read(id)).toMatchObject({ state: 'failed', failureReason: 'password_refused', refusedLogins: 1 });
      expect(access()?.status).toBe('refused');
      runJobAgain(database, { jobId: id, login: passwordLogin, tryAnyway: false }, options());
      expect(read(id)?.failureReason).toBeNull();
      await runNext();
      expect(read(id)).toMatchObject({ state: 'succeeded', failureReason: null });
      expect(access()?.status).toBe('untested');
    });

    it('gives a reason for a machine that is in use, and for a refused key', async () => {
      const keyLogin: Login = { method: 'fleet_key', keyType: 'rsa4096', sudoPassword: null };
      writeFileSync(join(fakes, 'occupied'), '');
      expect(read(await test(keyLogin))?.failureReason).toBe('machine_not_supported');
      writeFileSync(join(fakes, 'closed-127.0.0.1'), '');
      expect(read(await test(keyLogin))?.failureReason).toBe('key_refused');
    });

    it("keeps what is known about Fleet's key when a password is refused", async () => {
      writeFileSync(join(fakes, 'fail-base'), '');
      await setUp(passwordLogin);
      expect(access()?.status).toBe('working');
      await test({ ...passwordLogin, password: 'wrong' });
      expect(access()).toMatchObject({ method: 'fleet_key', status: 'working' });

      writeFileSync(join(fakes, 'closed-127.0.0.1'), '');
      await test({ method: 'fleet_key', keyType: 'rsa4096', sudoPassword: null });
      expect(access()?.status).toBe('working');
      await test({ method: 'fleet_key', keyType: 'ed25519', sudoPassword: null });
      expect(access()?.status).toBe('refused');
    });

    it('never hides a changed host key', async () => {
      writeFileSync(join(fakes, 'fail-base'), '');
      await setUp(passwordLogin);
      const changed = '#!/bin/sh\necho "Host key verification failed." >&2; exit 255\n';
      const fingerprint = await readFingerprint();
      writeFileSync(join(fakes, 'ssh'), changed);
      const input = { machineId, connection, fingerprint, login: passwordLogin, tryAnyway: true };
      const result = startLoginTest(database, input, options());
      await runNext();
      expect(result.ok && read(result.jobId)?.failureReason).toBe('host_key_changed');
      expect(access()?.status).toBe('host_key_changed');
    });
  });

  describe('with Tailscale SSH', () => {
    const tailscaleLogin: Login = { method: 'tailscale_ssh', sudoPassword: null };
    const refusal = 'tailscale: tailnet policy does not permit you to SSH to this node';
    const answerWith = (script: string) => writeFileSync(join(fakes, 'ssh'), `#!/bin/sh\n${script}\n`);
    const answers = (answerOfPorts: Record<number, 'accepts' | 'refuses'>) => {
      tailnetPorts = answerOfPorts;
    };
    const ways = () =>
      Object.fromEntries(
        database
          .select()
          .from(sshAccess)
          .all()
          .map(({ username, port, status }) => [`${username}:${port}`, status]),
      );

    beforeEach(() => {
      database.update(machineAddress).set({ address: '100.64.0.9', scope: 'tailnet' }).run();
      writeFileSync(join(fakes, 'audit-before.json'), auditWith([joinedAddress]));
      connection = { ...connection, port: 22 };
      answers({ 22: 'accepts' });
      onTestFinished(() => answers({}));
    });

    it("logs in as root without a key, and uses Fleet's key on its own port afterwards", async () => {
      const id = await setUp(tailscaleLogin);
      expect(read(id)).toMatchObject({ state: 'succeeded', needsLogin: false });
      expect(existsSync(join(fakes, 'added-key'))).toBe(false);
      const [first = ''] = readFileSync(join(fakes, 'ssh.log'), 'utf8').split('\n');
      expect(first).toContain('PreferredAuthentications=none');
      expect(first).toContain('StrictHostKeyChecking=yes');
      expect(ways()).toEqual({ 'root:22': 'untested', 'alex:5822': 'working' });
      expect(readFileSync(join(fakes, 'inventory-base'), 'utf8')).toContain('"ansible_user": "root"');
      expect(readFileSync(join(fakes, 'inventory-docker'), 'utf8')).toContain('"ansible_user": "alex"');
      expect(
        readMachineAccess(database, machineId, settings)
          ?.ways.map(({ method }) => method)
          .sort(),
      ).toEqual(['fleet_key', 'tailscale_ssh']);
    });

    it('stays root for the roles until the admin user is proven, because the rule names only root', async () => {
      await setUp(tailscaleLogin);
      const keepsRoot = (tags: string) =>
        /"fleet_sshd_keeps_first_user": (\w+)/.exec(readFileSync(join(fakes, `inventory-${tags}`), 'utf8'))?.[1];
      expect(keepsRoot('user')).toBe('true');
      expect(keepsRoot('sshd')).toBe('true');
      expect(keepsRoot('firewall')).toBe('false');
    });

    it('goes on as the admin user after a cut-off, and never calls the login through Tailscale refused', async () => {
      const statusOfRoot = () => database.select().from(sshAccess).where(eq(sshAccess.username, 'root')).get()?.status;
      writeFileSync(join(fakes, 'fail-sshd'), '');
      const id = await setUp(tailscaleLogin);
      expect(read(id)?.state).toBe('failed');
      expect(statusOfRoot()).toBe('working');
      rmSync(join(fakes, 'fail-sshd'));
      ports.probe.mockResolvedValueOnce('open').mockResolvedValueOnce('open');
      expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options())).toMatchObject({
        ok: true,
      });
      await runNext();
      expect(read(id)).toMatchObject({ state: 'succeeded', refusedLogins: 0 });
      expect(readFileSync(join(fakes, 'inventory-sshd'), 'utf8')).toContain('"ansible_user": "alex"');
      expect(statusOfRoot()).toBe('untested');
    });

    it('keeps the host keys that Tailscale made, and replaces none', async () => {
      const [made, used] = [join(fakes, 'machine/tailscale/ssh'), join(fakes, 'machine/ssh')];
      mkdirSync(made, { recursive: true });
      mkdirSync(used, { recursive: true });
      for (const type of ['ed25519', 'ecdsa']) {
        execFileSync('ssh-keygen', ['-q', '-t', type, '-N', '', '-f', join(made, `ssh_host_${type}_key`)]);
      }
      writeFileSync(join(used, 'ssh_host_ecdsa_key'), 'its own');
      await setUp(tailscaleLogin);
      const readKey = (folder: string, name: string) => readFileSync(join(folder, name), 'utf8');
      expect(readKey(used, 'ssh_host_ed25519_key')).toBe(readKey(made, 'ssh_host_ed25519_key'));
      expect(readKey(used, 'ssh_host_ed25519_key.pub')).toMatch(/^ssh-ed25519 /);
      expect(readKey(used, 'ssh_host_ecdsa_key')).toBe('its own');
    });

    it('stops when a host key cannot be kept', async () => {
      mkdirSync(join(fakes, 'machine/tailscale/ssh'), { recursive: true });
      writeFileSync(join(fakes, 'machine/tailscale/ssh/ssh_host_ed25519_key'), 'not a key');
      const id = await setUp(tailscaleLogin);
      expect(stateOf(id).preflight?.note).toContain('could not be saved');
      expect(existsSync(join(fakes, 'machine/ssh/ssh_host_ed25519_key'))).toBe(false);
    });

    it('is the only way for root on that port', async () => {
      const result = await start(passwordLogin);
      expect(result).toMatchObject({ ok: false, problem: expect.stringContaining('only for Tailscale SSH') as string });
    });

    it('names the rule when the policy refuses, and goes on without a login once it is there', async () => {
      answerWith(`echo '${refusal}' >&2; exit 255`);
      const id = await setUp(tailscaleLogin);
      expect(read(id)).toMatchObject({ failureReason: 'tailscale_ssh_refused', needsLogin: false, refusedLogins: 0 });
      expect(stateOf(id).preflight?.note).toContain('tag:fleet to tag:server with the user root');
      expect(runJobAgain(database, { jobId: id, login: passwordLogin, tryAnyway: false }, options())).toMatchObject({
        ok: false,
        problem: expect.stringContaining('only for Tailscale SSH') as string,
      });
      writeFileSync(join(fakes, 'ssh'), `#!/bin/sh\nhere=$(dirname "$0")\n${programs.ssh}\n`);
      expect(runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options())).toMatchObject({
        ok: true,
      });
      await runNext();
      expect(read(id)?.state).toBe('succeeded');
    });

    it('never offers a key there, also after a login that worked', async () => {
      writeFileSync(join(fakes, 'fail-base'), '');
      const id = await setUp(tailscaleLogin);
      expect(ways()).toMatchObject({ 'root:22': 'working' });
      const fingerprint = await readFingerprint();
      answerWith("echo 'Permission denied (publickey,password).' >&2; exit 255");
      const test = startLoginTest(
        database,
        { machineId, connection, fingerprint, login: tailscaleLogin, tryAnyway: false },
        options(),
      );
      await runNext();
      expect(test.ok && read(test.jobId)?.failureReason).toBe('tailscale_ssh_off');
      expect(ways()).toMatchObject({ 'root:22': 'refused' });
      expect(read(id)?.refusedLogins).toBe(0);
    });

    it('says that the rule must not ask for a check', async () => {
      answerWith("echo '# Tailscale SSH requires an additional check.' >&2; exit 255");
      const id = await setUp(tailscaleLogin);
      expect(read(id)?.failureReason).toBe('tailscale_ssh_refused');
      expect(stateOf(id).preflight?.note).toContain('to be approved in a browser');
    });

    it('says that Tailscale SSH is off when nothing or the normal SSH server answers', async () => {
      answerWith("echo 'Permission denied (publickey,password).' >&2; exit 255");
      expect(read(await setUp(tailscaleLogin))?.failureReason).toBe('tailscale_ssh_off');
      const id = await setUp(tailscaleLogin);
      answers({ 22: 'refuses' });
      runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
      await runNext();
      expect(read(id)?.failureReason).toBe('tailscale_ssh_off');
      expect(stateOf(id).preflight?.note).toContain('sudo tailscale set --ssh');
    });

    it('says that the central machine blocks it when only port 22 is silent', async () => {
      answers({ 5822: 'refuses' });
      startHostKeyReading(database, { machineId, connection }, options());
      const { id } = database.select().from(job).get() ?? { id: '' };
      await runNext();
      expect(read(id)?.failureReason).toBe('tailscale_ssh_blocked');
      expect(read(id)?.steps[0]?.note).toContain('install.sh for the Fleet host again');
    });

    it('waits two minutes for a machine that is not on the tailnet', async () => {
      answers({});
      startHostKeyReading(database, { machineId, connection }, options());
      const { id } = database.select().from(job).get() ?? { id: '' };
      vi.spyOn(Date, 'now').mockReturnValueOnce(0);
      await runNext();
      vi.restoreAllMocks();
      expect(read(id)?.failureReason).toBe('not_on_tailnet');
    });

    it('is only for root on port 22, and never for a Proxmox node', async () => {
      connection = { ...connection, username: 'ubuntu' };
      const result = await start(tailscaleLogin);
      expect(result).toMatchObject({
        ok: false,
        problem: expect.stringContaining('only as root on port 22') as string,
      });
      connection = { ...connection, username: 'root' };
      await readFingerprint();
      const methodOfRoot = () =>
        readMachineAccess(database, machineId, settings)?.ways.find(({ username }) => username === 'root')?.method;
      expect(methodOfRoot()).toBe('tailscale_ssh');
      const { id: primaryRoleId } = database.select().from(role).where(eq(role.code, 'pve')).get() ?? {};
      database.update(machine).set({ primaryRoleId }).run();
      expect(methodOfRoot()).toBe('fleet_key');
    });
  });

  it('refuses another fingerprint than the one the owner saw', async () => {
    startHostKeyReading(database, { machineId, connection }, options());
    await runNext();
    const fingerprint = `SHA256:${'A'.repeat(43)}`;
    const other = { machineId, connection, fingerprint, login: passwordLogin, tryAnyway: false };
    expect(startSetup(database, other, options())).toEqual({
      ok: false,
      problem: 'The fingerprint is no longer the one you saw. Read it again',
    });
  });
});

describe('setting up a Proxmox node', () => {
  const secret = '7d6c1a52-6a0f-4a0e-9d0b-0f2f3c4d5e6f';
  const answer = {
    token_id: 'fleet@pve!fleet',
    secret,
    changes: ['Created the account fleet@pve'],
    privileges: ['Sys.Audit', 'VM.Audit'],
    nodes: ['atlas'],
  };
  const saveAnswer = (values: object) =>
    writeFileSync(join(fakes, 'token.json'), JSON.stringify({ ...answer, ...values }));

  beforeEach(() => {
    isStillOpen = false;
    const { id: primaryRoleId } = database.select().from(role).where(eq(role.code, 'pve')).get() ?? {};
    database.update(machine).set({ primaryRoleId }).run();
    writeFileSync(
      join(fakes, 'node'),
      'version=pve-manager/9.3.1/4cbab754 (running kernel: 7.0.14-37-pve)\nsettings=mounted\n',
    );
    saveAnswer({});
  });

  it('runs only the roles for a node, closes nothing before the login over the tailnet, and keeps the token locked', async () => {
    const id = await setUp(passwordLogin);
    expect(read(id)).toMatchObject({ state: 'succeeded', type: 'set_up_proxmox_node', needsLogin: false });
    expect(lifecycle()).toBe('active');
    expect(tagsRun()).toEqual([
      'proxmox_repositories',
      'proxmox_clock',
      'proxmox_users',
      'tailscale',
      'proxmox_ssh',
      'proxmox_ssh,proxmox_firewall',
      'audit',
    ]);
    expect(new Set(readFileSync(join(fakes, 'playbooks'), 'utf8').trim().split('\n'))).toEqual(
      new Set(['proxmox.yml']),
    );
    for (const tag of ['proxmox_ssh', 'proxmox_ssh,proxmox_firewall']) {
      const inventory = readFileSync(join(fakes, `inventory-${tag}`), 'utf8');
      expect(inventory).toContain('"ansible_host": "100.64.0.9"');
      expect(inventory).toContain('"ansible_port": 5822');
    }
    expect(readProxmoxToken(settings, machineId)).toEqual({ tokenId: 'fleet@pve!fleet', secret });
    const stored = JSON.stringify([
      database.select().from(jobStep).all(),
      database.select().from(event).all(),
      readJobLog(database, id, null),
    ]);
    expect(stored).toContain('can read atlas and change nothing');
    expect(stored).not.toContain(secret);
    const sealed = join(settings.FLEET_DATA_DIRECTORY, 'integrations', `proxmox-${machineId}`);
    expect(readFileSync(sealed, 'utf8')).not.toContain(secret);
  });

  describe('that is set up', () => {
    const guests = (names: string[]) => ({
      status: 'known',
      value: names.map((name, index) => ({
        id: 101 + index,
        kind: 'lxc',
        name,
        state: 'running',
        is_template: false,
        cores: 1,
        memory_bytes: 1024 ** 3,
        disks: [],
        networks: [],
      })),
    });
    const answerWith = (names: string[]) => {
      const node = { status: 'known', value: { name: 'atlas', version: '9.3.1', in_cluster: false } };
      const proxmox = { node, storage: { status: 'known', value: [] }, guests: guests(names) };
      writeFileSync(join(fakes, 'audit.json'), JSON.stringify({ schema_version: 1, sections: { proxmox } }));
    };
    const readNodes = () => readProxmoxNodes(database, settings, new AbortController().signal);
    const guestNames = () => listGuests(database, machineId).map(({ name }) => name);
    const ways = () => database.select().from(sshAccess).all();

    it('is read again without a job, over the tailnet, and a failure changes nothing about its login', async () => {
      answerWith([]);
      await setUp(passwordLogin);
      rmSync(join(fakes, 'ssh.log'));
      answerWith(['web']);
      await readNodes();
      expect(guestNames()).toEqual(['web']);
      expect(readFileSync(join(fakes, 'ssh.log'), 'utf8')).toMatch(/-p 5822 -l alex -- 100\.64\.0\.9 /);

      const before = ways();
      writeFileSync(join(fakes, 'closed-100.64.0.9'), '');
      await expect(readNodes()).rejects.toThrow('atlas: Permission denied (publickey).');
      expect(ways()).toEqual(before);
      expect(database.select().from(event).where(eq(event.type, 'login_refused')).all()).toEqual([]);
      expect(guestNames()).toEqual(['web']);
    });

    it('is not read before its setup is finished', async () => {
      answerWith(['web']);
      await readNodes();
      expect(existsSync(join(fakes, 'ssh.log'))).toBe(false);
      database.update(machine).set({ lifecycle: 'active' }).run();
      await expect(readNodes()).rejects.toThrow('Fleet has no working login there');
    });
  });

  it('is set up at home too, and tells the roles when the home network is not known instead of stopping', async () => {
    database.update(machine).set({ hosting: 'home' }).run();
    writeFileSync(join(fakes, 'audit.json'), JSON.stringify({ schema_version: 1, sections: {} }));
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    const inventory = readFileSync(join(fakes, 'inventory-proxmox_ssh,proxmox_firewall'), 'utf8');
    expect(inventory).toContain('"fleet_hosting": "home"');
    expect(inventory).toContain('"fleet_home_network": ""');
  });

  it('leaves every way in open without a tailnet', async () => {
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: undefined };
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    expect(stateOf(id)).toMatchObject({ proxmox_ssh: { state: 'skipped' }, proxmox_firewall: { state: 'skipped' } });
    expect(tagsRun()).not.toContain('proxmox_ssh,proxmox_firewall');
  });

  it('goes on over the tailnet after a closing step has lost the connection, and never reports it as skipped', async () => {
    writeFileSync(join(fakes, 'lost-proxmox_ssh,proxmox_firewall'), '');
    const id = await setUp(passwordLogin);
    expect(stateOf(id).proxmox_firewall).toMatchObject({ state: 'failed' });
    rmSync(join(fakes, 'lost-proxmox_ssh,proxmox_firewall'));
    runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
    await runNext();
    expect(stateOf(id).proxmox_firewall).toMatchObject({ state: 'succeeded' });
    // With the SSH role, because passwords may have been turned on again in the meantime.
    expect(tagsRun().slice(-2)).toEqual(['proxmox_ssh,proxmox_firewall', 'audit']);
    expect(readFileSync(join(fakes, 'inventory-proxmox_ssh,proxmox_firewall'), 'utf8')).toContain(
      '"ansible_host": "100.64.0.9"',
    );
  });

  it('shows why a role left its work out', async () => {
    writeFileSync(
      join(fakes, 'ansible-playbook'),
      programs['ansible-playbook']
        .replace('#', '')
        .replace(/^/, '#!/bin/sh\nhere=$(dirname "$0")\n')
        .replace(
          /printf .*\n/,
          `echo '{"_event":"v2_runner_on_ok","task":{"name":"Say"},"hosts":{"atlas":{"action":"debug","msg":"Skipped: it has a subscription."}}}'\n`,
        ),
    );
    chmodSync(join(fakes, 'ansible-playbook'), 0o700);
    const id = await setUp(passwordLogin);
    expect(stateOf(id).proxmox_repositories).toEqual({ state: 'skipped', note: 'It has a subscription.' });
  });

  it('fails when a port still answers from outside, and when the token may do more than read', async () => {
    isStillOpen = true;
    const id = await setUp(passwordLogin);
    expect(stateOf(id).proxmox_firewall).toMatchObject({ state: 'failed' });
    expect(stateOf(id).proxmox_firewall?.note).toContain('port 22 of 127.0.0.1 still responds');
    isStillOpen = false;
    saveAnswer({ privileges: ['Sys.Audit', 'VM.PowerMgmt'] });
    runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
    await runNext();
    expect(stateOf(id).proxmox_api?.note).toContain('has more than read-only permissions: VM.PowerMgmt');

    // The node then checks the saved secret and makes no other.
    saveAnswer({ secret: null, changes: [] });
    runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
    await runNext();
    expect(read(id)?.state).toBe('succeeded');
    expect(readFileSync(join(fakes, 'token-program'), 'utf8')).toContain(`SAVED_SECRET = "${secret}"`);
    expect(readProxmoxToken(settings, machineId)?.secret).toBe(secret);
  });

  it.each([
    ['', 'does not run Proxmox VE'],
    ['version=pve-manager/8.4.1/abc\nsettings=mounted\n', 'can only set up version 9'],
    ['version=pve-manager/9.3.1/abc\n', 'cannot be read'],
  ])('refuses a machine that it cannot set up as a node, and changes nothing: %j', async (node, problem) => {
    writeFileSync(join(fakes, 'node'), node);
    const id = await setUp(passwordLogin);
    expect(stateOf(id).preflight).toMatchObject({ state: 'failed' });
    expect(stateOf(id).preflight?.note).toContain(problem);
    expect(existsSync(join(fakes, 'tags'))).toBe(false);
  });
});

describe('connecting a machine to Pulse', () => {
  let pulse: FakePulse;
  /** The fake makes `token-1` first, then `token-2`. */
  const reportWith = (tokenId: string) => {
    pulse.items = [{ ...atlasItem, agent: { ...atlasItem.agent, tokenId } }];
  };

  beforeEach(async () => {
    pulse = await startFakePulse();
    onTestFinished(() => pulse.stop());
    savePulseAccess(database, settings, pulse.access, actor);
  });

  it('installs the agent with a token of its own, and replaces that token when it is installed again', async () => {
    reportWith('token-1');
    const id = await setUp(passwordLogin);
    expect(stateOf(id).pulse).toMatchObject({ state: 'succeeded' });
    expect(tagsRun()).toContain('pulse_agent');
    const inventory = readFileSync(join(fakes, 'inventory-pulse_agent'), 'utf8');
    expect(inventory).toContain(pulse.access.agentAddress);
    const token = '1'.repeat(64);
    expect(readFileSync(join(fakes, 'pulse-token'), 'utf8')).toContain(token);
    const stored = JSON.stringify([database.select().from(jobStep).all(), readJobLog(database, id, null)]);
    for (const text of [stored, inventory, readFileSync(join(fakes, 'ssh.log'), 'utf8')]) {
      expect(text).not.toContain(token);
      expect(text).not.toContain(pulse.access.setupToken);
    }
    expect(pulse.tokens).toMatchObject([{ id: 'token-1', name: `fleet-agent-${machineId}` }]);

    reportWith('token-2');
    const again = startPulseInstallation(database, machineId, options());
    if (!again.ok) throw new Error(again.problem);
    await runNext();
    expect(read(again.jobId)).toMatchObject({ state: 'succeeded', type: 'install_pulse_agent' });
    expect(pulse.tokens.map(({ id: tokenId }) => tokenId)).toEqual(['token-2']);
  });

  it('takes no token away that the agent can have, when it does not work the second time', async () => {
    reportWith('token-1');
    await setUp(passwordLogin);
    writeFileSync(join(fakes, 'fail-pulse_agent'), '');
    const again = startPulseInstallation(database, machineId, options());
    if (!again.ok) throw new Error(again.problem);
    await runNext();
    expect(read(again.jobId)?.state).toBe('failed');
    expect(pulse.tokens.map(({ id }) => id)).toEqual(['token-1', 'token-2']);
  });

  it('refuses a machine that is not on the tailnet, such as one behind a home gateway', async () => {
    reportWith('token-1');
    await setUp(passwordLogin);
    database.delete(machineAddress).where(eq(machineAddress.scope, 'tailnet')).run();
    expect(startPulseInstallation(database, machineId, options())).toMatchObject({
      ok: false,
      problem: expect.stringContaining('behind a home gateway needs its own Tailscale') as string,
    });
  });

  it('says why the agent cannot be installed', async () => {
    writeFileSync(join(fakes, 'fail-pulse_agent'), '');
    const id = await setUp(passwordLogin);
    expect(stateOf(id).pulse).toMatchObject({ state: 'skipped' });
    expect(stateOf(id).pulse?.note).toContain('No space left');
  });

  it('closes public SSH and ends the setup without Pulse, and warns until it is connected', async () => {
    pulse.isWorking = false;
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    expect(stateOf(id)).toMatchObject({ lockdown: { state: 'succeeded' }, finalize: { state: 'succeeded' } });
    expect(database.select().from(machine).get()).toMatchObject({ lifecycle: 'active', manageLevel: 'manage' });
    const problem = () => readPulseUsage(database, machineId, settings)?.connectionProblem;
    expect(problem()).toContain('Pulse');

    const failing = startPulseInstallation(database, machineId, options());
    if (!failing.ok) throw new Error(failing.problem);
    await runNext();
    expect(read(failing.jobId)?.state).toBe('failed');
    expect(problem()).toContain('Pulse');

    pulse.isWorking = true;
    reportWith(`token-${pulse.tokens.length + 1}`);
    const again = startPulseInstallation(database, machineId, options());
    if (!again.ok) throw new Error(again.problem);
    await runNext();
    expect(read(again.jobId)?.state).toBe('succeeded');
    expect(problem()).toBeNull();
  });

  it('ends the warning when the machine reports after the setup, and not for an older report', async () => {
    pulse.isWorking = false;
    await setUp(passwordLogin);
    const saveReport = (reportedAt: Date) => {
      const payload = {
        isUp: true,
        cpuPercent: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        diskUsedBytes: null,
        diskTotalBytes: null,
        threads: null,
        startedAt: null,
        gatewayInterface: null,
        networks: [],
        alerts: [],
        reportedAt: reportedAt.toISOString(),
      };
      database.delete(snapshot).where(eq(snapshot.integration, 'pulse')).run();
      database.insert(snapshot).values({ machineId, integration: 'pulse', payload, fetchedAt: new Date() }).run();
    };
    const problem = () => readPulseUsage(database, machineId, settings)?.connectionProblem;
    saveReport(new Date(Date.now() - 3_600_000));
    expect(problem()).toContain('Pulse');
    saveReport(new Date(Date.now() + 60_000));
    expect(problem()).toBeNull();
  });

  it('asks Pulse only after every way in is closed', () => {
    const { set_up_machine: server, set_up_proxmox_node: node } = jobStepKeys;
    expect(server.indexOf('pulse')).toBeGreaterThan(server.indexOf('lockdown'));
    expect(node.indexOf('pulse')).toBeGreaterThan(node.indexOf('proxmox_firewall'));
  });

  it('says that Pulse cannot be reached', async () => {
    pulse.isWorking = false;
    const id = await setUp(passwordLogin);
    expect(stateOf(id).pulse).toMatchObject({ state: 'skipped' });
    expect(stateOf(id).pulse?.note).toContain('Pulse');
  });

  it('gives a Proxmox node to Pulse with its certificate, and installs nothing there', async () => {
    isStillOpen = false;
    const { id: primaryRoleId } = database.select().from(role).where(eq(role.code, 'pve')).get() ?? {};
    database.update(machine).set({ primaryRoleId }).run();
    writeFileSync(join(fakes, 'node'), 'version=pve-manager/9.3.1/4cbab754\nsettings=mounted\n');
    writeFileSync(
      join(fakes, 'token.json'),
      JSON.stringify({
        token_id: 'fleet@pve!fleet',
        secret: '7d6c1a52-6a0f-4a0e-9d0b-0f2f3c4d5e6f',
        changes: [],
        privileges: ['Sys.Audit'],
        nodes: ['atlas'],
      }),
    );
    const id = await setUp(passwordLogin);
    expect(stateOf(id).pulse).toMatchObject({ state: 'succeeded' });
    expect(tagsRun()).not.toContain('pulse_agent');
    expect(pulse.nodes).toMatchObject([
      {
        name: 'atlas',
        host: 'https://100.64.0.9:8006',
        tokenName: 'fleet@pve!fleet',
        fingerprint: `${'ab'.repeat(31)}cd`,
        verifySSL: true,
      },
    ]);
  });
});

describe('preparing a machine for Dokploy', () => {
  let dokploy: DokployWithServers;
  const connect = () => {
    dokployReadAccess.save(settings, dokploy.readAccess);
    dokploySetupAccess.save(settings, dokploy.setupAccess);
  };
  const prepare = async () => {
    const started = startRegistration(database, machineId, options());
    if (!started.ok) throw new Error(started.problem);
    await runNext();
    return started.jobId;
  };
  const noteOf = (id: string) => stateOf(id).dokploy?.note;
  const logOf = (id: string) => JSON.stringify(readJobLog(database, id, null));
  const moveTo = (address: string) => {
    database
      .update(machineAddress)
      .set({ status: 'missing', isPrimary: false })
      .where(eq(machineAddress.scope, 'tailnet'))
      .run();
    const seen = { firstSeenAt: new Date(), lastSeenAt: new Date(), source: 'detected', isPrimary: true } as const;
    database
      .insert(machineAddress)
      .values({ machineId, address, family: 'ipv4', scope: 'tailnet', ...seen })
      .run();
  };

  beforeEach(async () => {
    dokploy = await startDokployWithServers();
    onTestFinished(() => dokploy.stop());
  });

  it('adds it in a setup with its address on the tailnet, and shows the key for setups nowhere', async () => {
    connect();
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    expect(stateOf(id).dokploy).toMatchObject({ state: 'succeeded' });
    expect(tagsRun()).toEqual([
      'base',
      'user',
      'sshd',
      'tailscale',
      'firewall',
      'docker',
      'audit',
      'lockdown',
      'dokploy_remote',
    ]);
    expect(dokploy.state.servers).toMatchObject([
      { name: 'atlas', ipAddress: '100.64.0.9', port: 5822, username: adminUser, enableDockerCleanup: false },
    ]);
    const inventory = readFileSync(join(fakes, 'inventory-dokploy_remote'), 'utf8');
    expect(inventory).toContain(dokployPublicKey);
    expect(readDokployOfMachine(database, machineId, settings)).toEqual({
      registeredAt: '100.64.0.9',
      newAddress: null,
      problem: null,
      setupProblem: null,
    });
    const stored = JSON.stringify([
      database.select().from(job).all(),
      database.select().from(jobStep).all(),
      database.select().from(event).all(),
      readJobLog(database, id, null),
    ]);
    for (const text of [stored, inventory, readFileSync(join(fakes, 'ssh.log'), 'utf8')]) {
      expect(text).not.toContain(dokploy.setupAccess.key);
      expect(text).not.toContain(dokployPrivateKey);
    }
  });

  it('is skipped in a setup without the keys, and is done later from its page without changing anything twice', async () => {
    const id = await setUp(passwordLogin);
    expect(read(id)?.state).toBe('succeeded');
    expect(noteOf(id)).toContain('Dokploy is not connected to Fleet yet');
    expect(startRegistration(database, machineId, options())).toMatchObject({ ok: false });

    connect();
    expect(read(await prepare())?.state).toBe('succeeded');
    const second = await prepare();
    expect(read(second)?.state).toBe('succeeded');
    expect(logOf(second)).toContain('Dokploy already has the machine');
    expect(dokploy.state).toMatchObject({ servers: { length: 1 }, keys: { length: 1 }, setups: 1 });
  });

  it('closes public SSH and ends the setup also when Dokploy is down, and says so until it is done', async () => {
    connect();
    dokploy.stop();
    const id = await setUp(passwordLogin);
    const page = read(id);
    expect(page?.state).toBe('succeeded');
    expect(stateOf(id)).toMatchObject({ lockdown: { state: 'succeeded' }, finalize: { state: 'succeeded' } });
    expect(stateOf(id).dokploy).toMatchObject({ state: 'skipped' });
    expect(page?.withoutSteps).toEqual([
      { key: 'dokploy', title: 'Prepare the machine for Dokploy', problem: 'Dokploy cannot be reached' },
    ]);
    const problem = () => readDokployOfMachine(database, machineId, settings)?.setupProblem;
    expect(problem()).toBe('Dokploy cannot be reached');

    await prepare();
    expect(problem()).toBe('Dokploy cannot be reached');
    dokploy = await startDokployWithServers();
    onTestFinished(() => dokploy.stop());
    connect();
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(problem()).toBeNull();
  }, 30_000);

  it('ends the setup when another program has a web port, and says which', async () => {
    connect();
    const reason = 'Dokploy needs ports 80 and 443 of the machine, and nginx has one of them';
    writeFileSync(
      join(fakes, 'ansible-playbook'),
      `#!/bin/sh\nhere=$(dirname "$0")\n${programs['ansible-playbook']}\n` +
        `[ "$4" != dokploy_remote ] || echo '{"_event":"v2_runner_on_ok","task":{"name":"Say"},"hosts":{"atlas":{"action":"debug","msg":"Skipped: ${reason}"}}}'\n`,
    );
    const id = await setUp(passwordLogin);
    expect(read(id)).toMatchObject({ state: 'succeeded', withoutSteps: [{ key: 'dokploy', problem: reason }] });
    expect(readDokployOfMachine(database, machineId, settings)).toMatchObject({
      registeredAt: null,
      setupProblem: reason,
    });
    expect(dokploy.state.servers).toEqual([]);
    dokploySetupAccess.remove(settings);
    expect(readDokployOfMachine(database, machineId, settings)?.setupProblem).toBeNull();
  });

  it('asks Dokploy only after public SSH is closed', () => {
    const { set_up_machine: steps } = jobStepKeys;
    expect(steps.indexOf('dokploy')).toBeGreaterThan(steps.indexOf('lockdown'));
  });

  it('goes on with the server of a job that was cut off after it had added it', async () => {
    await setUp(passwordLogin);
    connect();
    const stopping = new AbortController();
    const create = dokploy.answers.get('server.create');
    dokploy.answers.set('server.create', (response, body) => {
      create?.(response, body);
      stopping.abort(new Error('Stopping'));
    });
    const started = startRegistration(database, machineId, options());
    await runNext(stopping.signal);
    expect(read(started.ok ? started.jobId : '')?.state).toBe('interrupted');
    expect(dokploy.state).toMatchObject({ servers: { length: 1 }, setups: 0 });
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(dokploy.state).toMatchObject({ servers: { length: 1 }, setups: 1 });
  });

  it('gives Dokploy the new address of the machine, and keeps everything else of the server', async () => {
    await setUp(passwordLogin);
    connect();
    await prepare();
    moveTo('100.64.0.77');
    expect(readDokployOfMachine(database, machineId, settings)).toMatchObject({
      registeredAt: '100.64.0.9',
      newAddress: '100.64.0.77',
    });
    const id = await prepare();
    expect(read(id)?.state).toBe('succeeded');
    expect(dokploy.state.servers).toMatchObject([{ ipAddress: '100.64.0.77', enableDockerCleanup: false }]);
    expect(readDokployOfMachine(database, machineId, settings)).toMatchObject({ newAddress: null });
  });

  it('stops when two servers are this machine, and when the owner added it with another login', async () => {
    await setUp(passwordLogin);
    connect();
    const own = {
      serverId: 'server-9',
      name: 'by hand',
      ipAddress: '100.64.0.9',
      port: 22,
      username: 'root',
      sshKeyId: null,
      serverType: 'deploy',
      enableDockerCleanup: true,
    };
    dokploy.state.servers.push(own);
    const other = await prepare();
    expect(noteOf(other)).toContain('logs in as root on port 22');
    dokploy.state.servers.push({ ...own, serverId: 'server-10', name: 'again' });
    const two = await prepare();
    expect(noteOf(two)).toContain('by hand (100.64.0.9) and again (100.64.0.9)');
    // Neither put a key on the machine or changed anything in Dokploy.
    expect(existsSync(join(fakes, 'inventory-dokploy_remote'))).toBe(false);
    expect(dokploy.requests.filter(({ method }) => method === 'POST')).toEqual([]);
  });

  it('knows the machine by its other addresses, and adds no second server beside one that the owner made', async () => {
    await setUp(passwordLogin);
    connect();
    const server = {
      serverId: 'server-9',
      name: 'by hand',
      ipAddress: '192.0.2.10',
      port: fleetSshPort,
      username: adminUser,
      sshKeyId: null,
      serverType: 'deploy',
      enableDockerCleanup: true,
    };
    const publicAddress = database.select().from(machineAddress).where(eq(machineAddress.scope, 'public')).get();
    server.ipAddress = publicAddress?.address ?? '';
    expect(server.ipAddress).not.toBe('');
    dokploy.state.servers.push(server);
    expect(noteOf(await prepare())).toContain('Change it there to 100.64.0.9, its address on the tailnet');
    expect(dokploy.state.servers).toHaveLength(1);

    // One that Fleet registered gets its address back.
    server.ipAddress = '100.64.0.9';
    await prepare();
    server.ipAddress = publicAddress?.address ?? '';
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(dokploy.state.servers).toMatchObject([{ serverId: 'server-9', ipAddress: '100.64.0.9' }]);
  });

  it.each(['Box.example.dev', 'app01.example.dev', 'www.example.dev'])(
    'recognises a server that was entered as %s, a name that leads to the machine',
    async (ipAddress) => {
      await setUp(passwordLogin);
      connect();
      const { id: domainId } = database
        .insert(domain)
        .values({ name: 'example.dev', provider: 'porkbun', managed: true })
        .returning()
        .get();
      const records = [
        { type: 'CNAME', name: 'www', content: 'app01.example.dev.' },
        { type: 'CNAME', name: 'app01', content: 'box.example.dev' },
        { type: 'A', name: 'box', content: '100.64.0.9' },
      ];
      database
        .insert(dnsRecord)
        .values(records.map((record) => ({ domainId, owner: 'external' as const, ...record })))
        .run();
      const own = { name: 'by hand', ipAddress, port: fleetSshPort, username: adminUser };
      dokploy.state.servers.push({
        serverId: 'server-9',
        sshKeyId: null,
        serverType: 'deploy',
        enableDockerCleanup: true,
        ...own,
      });
      expect(noteOf(await prepare())).toContain(`uses ${ipAddress}. Change it there to 100.64.0.9`);
      expect(dokploy.state.servers).toHaveLength(1);
    },
  );

  it('gives a server the key of Fleet when Dokploy does not list the one that it has', async () => {
    connect();
    await setUp(passwordLogin);
    const [server] = dokploy.state.servers;
    if (!server) throw new Error('There is no server');
    const { sshKeyId } = server;
    server.sshKeyId = 'key-gone';
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(dokploy.state.servers).toMatchObject([{ sshKeyId }]);
  });

  it('leaves alone a server that the owner adds while the role runs', async () => {
    await setUp(passwordLogin);
    connect();
    const own = {
      serverId: 'server-9',
      name: 'by hand',
      ipAddress: '100.64.0.9',
      port: fleetSshPort,
      username: adminUser,
      sshKeyId: 'key-own',
      serverType: 'deploy',
      enableDockerCleanup: true,
    };
    const list = dokploy.answers.get('server.all');
    dokploy.answers.set('server.all', (response, body) => {
      list?.(response, body);
      if (dokploy.state.servers.length === 0) dokploy.state.servers.push({ ...own });
    });
    expect(noteOf(await prepare())).toContain('was given another SSH key in Dokploy meanwhile');
    Object.assign(dokploy.state.servers[0] ?? {}, { username: 'root' });
    expect(noteOf(await prepare())).toContain('logs in as root');
    expect(dokploy.state.servers).toEqual([{ ...own, username: 'root' }]);
  });

  it('goes on looking when Dokploy gives no answer during its own setup', async () => {
    await setUp(passwordLogin);
    connect();
    const validate = dokploy.answers.get('server.validate');
    let looks = 0;
    dokploy.answers.set('server.validate', (response, body) => {
      looks += 1;
      if (dokploy.state.setups > 0 && looks < 4) return response.writeHead(503).end();
      return validate?.(response, body);
    });
    expect(read(await prepare())?.state).toBe('succeeded');
  }, 30_000);

  it('uses the key that the server has in Dokploy, and gives one to a server without', async () => {
    await setUp(passwordLogin);
    connect();
    const ownKey = 'ssh-ed25519 AAAAOwnKey mine';
    dokploy.state.keys.push({ sshKeyId: 'key-own', name: 'mine', publicKey: ownKey });
    const server = {
      serverId: 'server-9',
      name: 'by hand',
      ipAddress: '100.64.0.9',
      port: fleetSshPort,
      username: adminUser,
      sshKeyId: 'key-own' as string | null,
      serverType: 'deploy',
      enableDockerCleanup: true,
    };
    dokploy.state.servers.push(server);
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(readFileSync(join(fakes, 'inventory-dokploy_remote'), 'utf8')).toContain(ownKey);
    expect(dokploy.state.keys).toHaveLength(1);

    server.sshKeyId = null;
    expect(read(await prepare())?.state).toBe('succeeded');
    expect(dokploy.state.servers).toMatchObject([{ sshKeyId: 'key-2', enableDockerCleanup: true }]);
  });

  it('decides by what Dokploy finds, and not by the answer of its setup', async () => {
    await setUp(passwordLogin);
    connect();
    dokploy.state.doesSetupWork = false;
    const id = await prepare();
    expect(read(id)?.state).toBe('failed');
    expect(noteOf(id)).toContain('Missing: Traefik');
    expect(readDokployOfMachine(database, machineId, settings)?.registeredAt).toBeNull();
  }, 30_000);

  it('says that Dokploy cannot log in, and that it does not answer', async () => {
    await setUp(passwordLogin);
    connect();
    dokploy.state.isReachable = false;
    const id = await prepare();
    expect(noteOf(id)).toContain('cannot log in to the machine at 100.64.0.9');
    dokploy.stop();
    expect(noteOf(await prepare())).toBe('Dokploy cannot be reached');
  }, 30_000);

  it('puts nothing on the machine that is no public key', async () => {
    await setUp(passwordLogin);
    connect();
    dokploy.state.keys.push({ sshKeyId: 'key-1', name: 'Fleet', publicKey: 'command="x" ssh-ed25519 AAAA' });
    expect(noteOf(await prepare())).toContain('is a key that Fleet does not recognize');
    expect(existsSync(join(fakes, 'inventory-dokploy_remote'))).toBe(false);
  });
});
