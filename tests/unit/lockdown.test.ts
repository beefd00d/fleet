import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, jobStep, machine, machineAddress, role, sshAccess } from '../../src/server/database/schema';
import { cancelJob, runJobAgain, startLockdown, turnOffFirstLogin } from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs, interruptedNote } from '../../src/server/jobs/claimJob';
import { readJob } from '../../src/server/jobs/readJobs';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { findNetworkForRoles } from '../../src/server/machines/homeNetwork';
import { forgetLockdownState, saveLockdownState } from '../../src/server/ssh/lockdownState';
import { readPublicSsh } from '../../src/server/ssh/publicSsh';
import { jobDiskFullProblem, turnOffCommand, turnOnCommand, type JobType } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import type { PortAnswer } from '../../src/worker/ssh';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const adminUser = 'alex';
const publicAddress = '192.0.2.10';
const tailnetAddress = '100.64.0.9';

/**
 * Stand-ins that behave as one machine: `armed` holds how often its state can be read before the undo runs, and `mark`
 * exists while it is locked down. `cut-tailnet` makes every login over the tailnet fail once the change is made.
 */
const programs = {
  ssh: `for command; do :; done
case " $* " in *" ${tailnetAddress} "*) way=tailnet ;; *) way=public ;; esac
echo "$way $command" >> "$here/ssh.log"
if [ $way = tailnet ] && [ -e "$here/cut-tailnet" ] && [ -e "$here/changed" ]; then echo 'Connection timed out' >&2; exit 255; fi
if [ -e "$here/slow" ] && [ -e "$here/changed" ]; then sleep 30; fi
undo() { rm -f "$here/armed"; echo '{"finished_at":"2026-12-30T08:15:00Z","result":"restored"}' > "$here/last-run"; }
case "$command" in
  *'fleet-rollback status'*)
    if [ -e "$here/no-sudo" ]; then echo 'a password is required' >&2; exit 9; fi
    if [ -e "$here/armed" ]; then
      left=$(cat "$here/armed")
      if [ "$left" = 0 ]; then undo; else echo $((left - 1)) > "$here/armed"; fi
    fi
    if [ -e "$here/armed" ]; then armed=true; else armed=false; fi
    if [ -e "$here/last-run" ]; then last=$(cat "$here/last-run"); else last=null; fi
    echo 'Welcome to this server'
    echo "{\\"armed\\":$armed,\\"seconds_left\\":252,\\"last_run\\":$last}"
    if [ -e "$here/mark" ]; then cat "$here/mark"; fi ;;
  *'fleet-rollback confirm lockdown')
    if [ ! -e "$here/armed" ]; then echo 'nothing is armed' >&2; exit 3; fi
    rm "$here/armed"
    echo '{"locked_down": true, "confirmed_at": "2026-12-30T08:10:00Z"}' > "$here/mark"
    if [ -e "$here/slow-confirmation" ]; then sleep 30; fi
    if [ -e "$here/lose-answer" ]; then echo 'Connection reset' >&2; exit 255; fi ;;
  *'sh -s'*) cat > "$here/script"
    if grep -q END_OF_FLEET_AUDIT "$here/script"; then cat "$here/audit.json"; exit; fi
    if [ -e "$here/lose-answer" ] && grep -q "$(cat "$here/lose-answer")" "$here/script"; then echo 'Connection reset' >&2; exit 255; fi
    if [ -e "$here/break-sudo" ]; then touch "$here/no-sudo"; fi
    if grep -q terminate-user "$here/script"; then cat "$here/stopped" 2> /dev/null || echo result=stopped
    elif grep -q 'result=armed' "$here/script"; then echo "result=$(cat "$here/result")"; else echo "result=$(cat "$here/kept" 2> /dev/null || echo off)"; fi ;;
  'sudo -n true') if [ -e "$here/no-sudo" ]; then echo 'a password is required' >&2; exit 1; fi ;;
esac`,
  'ansible-playbook': `echo "$4" >> "$here/tags"; cat "$2" > "$here/inventory"
echo "tailnet the role" >> "$here/ssh.log"
touch "$here/changed"
if [ -e "$here/refuse" ]; then
  echo '{"_event":"v2_runner_on_failed","task":{"name":"Stop unless everything is ready"},"hosts":{"atlas":{"msg":["Lockdown is not safe yet. Nothing was changed.","Tailscale does not start at boot"]}}}'; exit 2
fi
if [ ! -e "$here/mark" ]; then echo "$(cat "$here/undo-after" 2> /dev/null || echo 9)" > "$here/armed"; fi
if [ -e "$here/cancel-undo" ]; then rm "$here/armed"; fi
if [ -e "$here/break-sudo-with-the-role" ]; then touch "$here/no-sudo"; fi
echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":1}}}'`,
};

const { answers } = vi.hoisted(() => ({ answers: { probe: (_host: string): PortAnswer => 'silent' } }));
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => ({
  ...(await importOriginal()),
  probePort: (host: string) => Promise.resolve(answers.probe(host)),
}));
// The waits are minutes long.
vi.mock('node:timers/promises', () => ({ setTimeout: () => new Promise((resolve) => setImmediate(resolve)) }));

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machineId: string;

const has = (name: string) => existsSync(join(fakes, name));
const set = (name: string, content = '') => writeFileSync(join(fakes, name), content);
const read = (name: string) => readFileSync(join(fakes, name), 'utf8');

beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', actor);
  fakes = createTemporaryDirectory();
  for (const [name, script] of Object.entries(programs)) {
    set(name, `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
    chmodSync(join(fakes, name), 0o700);
  }
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  // Over the tailnet it always answers. From the internet only while it is open.
  answers.probe = (host) => (host === tailnetAddress || (!has('armed') && !has('mark')) ? 'open' : 'silent');

  const directory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: adminUser,
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
  });
  database = await createDatabase();
  mkdirSync(join(directory, 'keys'), { mode: 0o700 });
  await makeMissingFleetKeys(database, settings);
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' }).id;
  const seenAt = new Date();
  const shared = { machineId, family: 'ipv4', source: 'detected', isPrimary: true, firstSeenAt: seenAt } as const;
  database
    .insert(machineAddress)
    .values([
      { ...shared, address: publicAddress, scope: 'public' },
      { ...shared, address: tailnetAddress, scope: 'tailnet' },
    ])
    .run();
  const way = { machineId, method: 'fleet_key', status: 'working', hostKey: 'ssh-ed25519 AAAAexample' } as const;
  database
    .insert(sshAccess)
    .values([
      { ...way, host: publicAddress, port: 22, username: 'ubuntu' },
      { ...way, host: publicAddress, port: 5822, username: adminUser },
      { ...way, host: tailnetAddress, port: 5822, username: adminUser },
    ])
    .run();
});

const options = () => ({ actor, settings });
async function runNext(stopping = new AbortController().signal) {
  const next = claimJob(database, Object.keys(jobDefinitions));
  if (!next) throw new Error('There is no job');
  await runJob(next, { database, settings, definitions: jobDefinitions, stopping });
}
const start = (mayRestart = false, homeNetwork: string | null = null) => {
  const result = startLockdown(database, { machineId, mayRestart, homeNetwork }, options());
  if (!result.ok) throw new Error(result.problem);
  return result.jobId;
};
async function lockDown(mayRestart = false) {
  const id = start(mayRestart);
  await runNext();
  return id;
}
const stepOf = (jobId: string) => {
  const step = readJob(database, jobId, adminUser)?.steps[0];
  const output = database.select().from(jobStep).where(eq(jobStep.jobId, jobId)).get()?.output ?? '';
  return { ...step, output };
};
const publicSsh = () => readPublicSsh(database, machineId, settings);
const changeMachine = (values: Partial<typeof machine.$inferInsert>) =>
  database.update(machine).set(values).where(eq(machine.id, machineId)).run();

function killWorker(jobId: string) {
  claimJob(database, Object.keys(jobDefinitions));
  database.update(jobStep).set({ status: 'running' }).where(eq(jobStep.jobId, jobId)).run();
  endInterruptedJobs(database, (transaction, ended) => jobDefinitions[ended.type as JobType].end?.(transaction, ended));
}
/** Refuses every change of rows of the logins while `isFull`. */
function fillLoginTable(isFull: () => boolean) {
  database.$client.function('check_space', () => {
    if (isFull()) throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    return null;
  });
  database.$client.exec(`create trigger full_disk before update on ssh_access begin select check_space(); end`);
}

describe('closing public SSH', () => {
  it('proves two logins, changes, proves another one, and only then confirms', async () => {
    const id = await lockDown();
    const { state, output } = stepOf(id);
    expect(state).toBe('succeeded');
    const commands = read('ssh.log').trim().split('\n');
    const confirmedAt = commands.findIndex((command) => command.includes('confirm lockdown'));
    const changedAt = commands.indexOf('tailnet the role');
    const isProof = (command: string) => command === 'tailnet sudo -n true';
    expect(commands.slice(0, changedAt).filter(isProof)).toHaveLength(2);
    expect(commands.slice(changedAt, confirmedAt).filter(isProof)).toHaveLength(1);
    expect(commands.every((command) => command.startsWith('tailnet'))).toBe(true);
    expect(read('inventory')).toMatch(/"fleet_lockdown_reboot": false.*"fleet_rollback_minutes": 5/);
    expect(output).toContain('Without the confirmation of Fleet it runs in 4 min 12 s');
    expect(output).toContain(`port 22 of ${publicAddress} does not answer any more`);
    expect(output).toContain('Confirmed');
    expect(publicSsh()).toMatchObject({ state: 'closed', closedSince: expect.stringContaining('Dec 30, 2026') });
    expect(database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all()).toHaveLength(1);
  });

  it('changes nothing the second time, and records no second event', async () => {
    const id = await lockDown(true);
    expect(read('inventory')).toContain('"fleet_lockdown_reboot": true');
    const again = runJobAgain(database, { jobId: id, login: null, tryAnyway: false }, options());
    if (!again.ok) throw new Error(again.problem);
    expect(again.jobId).not.toBe(id);
    await runNext();
    expect(stepOf(again.jobId)).toMatchObject({
      state: 'succeeded',
      output: expect.stringContaining('Nothing had to'),
    });
    expect(database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all()).toHaveLength(1);
  });

  it('confirms nothing without a login over the tailnet, and says when the machine went back', async () => {
    set('cut-tailnet');
    set('undo-after', '0');
    // The public way opens only after the undo, which nothing here starts by itself.
    const seen: string[] = [];
    answers.probe = (host) => {
      seen.push(host);
      return host === tailnetAddress || seen.length < 8 ? 'silent' : 'open';
    };
    const id = await lockDown();
    const { state, note, output } = stepOf(id);
    expect(state).toBe('failed');
    expect(note).toContain('could not connect to port 5822');
    expect(note).toContain('put its firewall and SSH settings back at 2026-12-30T08:15:00Z');
    expect(output).toContain('Its undo runs by itself');
    expect(read('ssh.log')).not.toContain('confirm');
    expect(has('mark')).toBe(false);
    expect(publicSsh()).toMatchObject({ state: 'open' });
  });

  it.each(['open', 'refused'] as const)(
    'confirms nothing while the internet still gets an answer: %s',
    async (answer) => {
      set('undo-after', '2');
      answers.probe = (host) => (host === tailnetAddress ? 'open' : answer);
      const id = await lockDown();
      expect(stepOf(id).note).toContain(`The internet still reaches port 22 of ${publicAddress}`);
      expect(read('ssh.log')).not.toContain('confirm');
      expect(has('mark')).toBe(false);
    },
  );

  it('says so when it cannot look from outside', async () => {
    answers.probe = (host) => (host === tailnetAddress ? 'open' : 'no_route');
    expect(stepOf(await lockDown())).toMatchObject({
      state: 'succeeded',
      output: expect.stringContaining(`has no way to ask port 22 of ${publicAddress}`),
    });
  });

  it('gives all reasons of the role when it refuses', async () => {
    set('refuse');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('Nothing was changed. Tailscale does not start at boot. The machine is as it was before');
  });

  it('notices a confirmation whose answer was lost', async () => {
    set('lose-answer');
    const id = await lockDown();
    expect(stepOf(id).state).toBe('succeeded');
    expect(publicSsh()?.state).toBe('closed');
  });

  it('fails when someone else confirmed and its own proof did not work', async () => {
    set('cut-tailnet');
    let publicProbesAfterwards = 0;
    answers.probe = (host) => {
      if (host === tailnetAddress && has('armed')) {
        rmSync(join(fakes, 'armed'));
        set('mark', '{"locked_down": true, "confirmed_at": "2026-12-30T08:09:00Z"}\n');
      }
      // One answer lets Fleet read what the machine says. The ones after it are the look from outside.
      return host === publicAddress && has('mark') && publicProbesAfterwards++ === 0 ? 'open' : 'silent';
    };
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('could not connect to port 5822');
    expect(note).toContain('was told at 2026-12-30T08:09:00Z to keep it so');
    expect(read('ssh.log')).not.toContain('confirm');
    expect(database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all()).toEqual([]);
  });

  it('does not call a machine closed that the internet reaches', async () => {
    await lockDown();
    expect(publicSsh()).toMatchObject({ state: 'closed', problem: null, checkedAt: expect.any(String) });
    answers.probe = () => 'open';
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('a rule that Fleet did not find lets the internet in');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('says that the result is not known when it is cancelled during the confirmation', async () => {
    set('slow-confirmation');
    const id = start();
    const running = runNext();
    await vi.waitFor(() => expect(has('mark')).toBe(true), 5000);
    cancelJob(database, id, options());
    await running;
    const { output } = stepOf(id);
    expect(output.match(/Sending the confirmation/g)).toHaveLength(1);
    expect(output).toContain('closed for good, or nothing was confirmed');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('waits for space on a full disk to save what the machine has confirmed', async () => {
    const save = database.transaction.bind(database);
    let refusals = 0;
    vi.spyOn(database, 'transaction').mockImplementation((...input) => {
      if (has('mark') && refusals < 2) {
        refusals += 1;
        throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
      }
      return save(...input);
    });
    const id = await lockDown();
    vi.restoreAllMocks();
    expect(refusals).toBe(2);
    expect(stepOf(id).state).toBe('succeeded');
    expect(publicSsh()?.state).toBe('closed');
  });

  it('does not wait for space while the undo runs', async () => {
    fillLoginTable(() => has('changed') && !has('last-run'));
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain(jobDiskFullProblem);
    expect(read('ssh.log')).not.toContain('confirm lockdown');
  });

  it('changes nothing on the machine when the disk is full before', async () => {
    vi.spyOn(database, 'delete').mockImplementation(() => {
      throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    });
    const id = await lockDown();
    vi.restoreAllMocks();
    expect(stepOf(id)).toMatchObject({ state: 'failed', note: jobDiskFullProblem });
    expect(has('tags')).toBe(false);
  });

  it('does not use the login on an old tailnet address', async () => {
    const old = { machineId, method: 'fleet_key', status: 'working', hostKey: 'ssh-ed25519 AAAAexample' } as const;
    database
      .insert(sshAccess)
      .values({ ...old, host: '100.64.0.1', port: 5822, username: adminUser })
      .run();
    database.update(sshAccess).set({ status: 'unreachable' }).where(eq(sshAccess.host, tailnetAddress)).run();
    expect(stepOf(await lockDown()).output).toContain(`on port 5822 of ${tailnetAddress}`);
  });

  it('does not call the machine as before when sudo breaks after the change', async () => {
    set('break-sudo-with-the-role');
    vi.spyOn(Date, 'now').mockImplementation(
      (
        (time) => () =>
          (time += 5000)
      )(Date.now()),
    );
    onTestFinished(() => void vi.restoreAllMocks());
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('could not see whether the machine has undone the change');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('says that the change stays when the undo was cancelled by hand', async () => {
    set('cancel-undo');
    answers.probe = (host) => (host === tailnetAddress || !has('changed') ? 'open' : 'silent');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('what was changed stays');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('fails when the machine had undone the change before the confirmation', async () => {
    set('undo-after', '0');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('no longer armed before Fleet confirmed');
    expect(has('mark')).toBe(false);
  });

  it('changes nothing when a login before it fails', async () => {
    set('no-sudo');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('cannot use sudo');
    expect(has('tags')).toBe(false);
  });

  it('waits for the undo of a lockdown that was cut off, and then starts again', async () => {
    set('armed', '3');
    const { state, output } = stepOf(await lockDown());
    expect(state).toBe('succeeded');
    expect(output.indexOf('was never confirmed')).toBeLessThan(output.indexOf('is undone since 2026-12-30T08:15:00Z'));
    expect(output.indexOf('is undone since')).toBeLessThan(output.indexOf('Confirmed'));
  });

  it.each(['the worker stops', 'the owner cancels'])('confirms nothing when %s in the middle', async (reason) => {
    set('slow');
    const id = start();
    const stopping = new AbortController();
    const running = runNext(stopping.signal);
    await vi.waitFor(() => expect(has('changed')).toBe(true), 5000);
    await vi.waitFor(() => expect(read('ssh.log').trim().split('\n').length).toBeGreaterThan(3), 5000);
    if (reason === 'the worker stops') stopping.abort();
    else cancelJob(database, id, options());
    await running;
    expect(stepOf(id).output).toContain('opens it again by itself, at the latest 15 minutes after');
    expect(read('ssh.log')).not.toContain('confirm');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('explains it also when the worker was killed', () => {
    const id = start();
    killWorker(id);
    expect(stepOf(id)).toMatchObject({ note: interruptedNote, output: expect.stringContaining('opens it again') });
  });

  it.each([
    [{ isCentral: true }, 'Fleet runs on this machine'],
    [{ kind: 'network_device' }, 'does not manage SSH on this kind'],
    [{ lifecycle: 'failed' }, 'Set the machine up first'],
  ] as const)('refuses %o', (values, problem) => {
    changeMachine(values);
    expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: null }, options())).toEqual({
      ok: false,
      problem: expect.stringContaining(problem),
    });
    expect(database.select().from(job).all()).toEqual([]);
  });

  it('shows nothing about it for a Proxmox node, whose setup closes SSH in its own way', () => {
    changeMachine({ primaryRoleId: database.select().from(role).where(eq(role.code, 'pve')).get()?.id });
    expect(publicSsh()).toBeNull();
  });

  it.each([
    ['pve', 'closes SSH to the internet itself'],
    ['nas', 'only watches a TrueNAS system'],
  ])('refuses a machine with the main role %s', (code, problem) => {
    changeMachine({ primaryRoleId: database.select().from(role).where(eq(role.code, code)).get()?.id });
    expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: null }, options())).toEqual({
      ok: false,
      problem: expect.stringContaining(problem),
    });
  });

  it('refuses a machine that is not on the tailnet', () => {
    database.delete(sshAccess).where(eq(sshAccess.host, tailnetAddress)).run();
    expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: null }, options())).toMatchObject({
      ok: false,
    });
  });

  describe('at home', () => {
    const homeNetwork = '192.168.1.0/24';
    /** What fleet-audit finds. */
    const foundOnMachine = (...addresses: [address: string, networkInterface: string][]) =>
      set(
        'audit.json',
        JSON.stringify({
          schema_version: 1,
          sections: {
            network: {
              addresses: {
                status: 'known',
                value: addresses.map(([address, networkInterface]) => ({
                  address,
                  interface: networkInterface,
                  family: 'ipv4',
                  scope: networkInterface === 'tailscale0' ? 'tailnet' : 'private',
                  prefix_length: networkInterface === 'tailscale0' ? 32 : 24,
                })),
              },
            },
          },
        }),
      );
    const addHomeAddress = (address: string, isPrimary = false) =>
      database
        .insert(machineAddress)
        .values({
          machineId,
          address,
          isPrimary,
          prefix: 24,
          family: 'ipv4',
          scope: 'lan',
          source: 'detected',
          firstSeenAt: new Date(),
          lastSeenAt: new Date(),
        })
        .run();
    const closeAtHome = async () => {
      const id = start(false, homeNetwork);
      await runNext();
      return stepOf(id);
    };

    beforeEach(() => {
      changeMachine({ hosting: 'home' });
      database.delete(machineAddress).where(eq(machineAddress.address, publicAddress)).run();
      foundOnMachine(['192.168.1.77', 'eth0'], [tailnetAddress, 'tailscale0']);
    });

    it('tells the role the home network that the owner confirmed', async () => {
      addHomeAddress('192.168.1.77', true);
      expect(publicSsh()).toMatchObject({
        problem: null,
        homeNetwork: { network: homeNetwork, address: '192.168.1.77' },
      });
      const { state, output } = await closeAtHome();
      expect(state).toBe('succeeded');
      expect(output).toContain(`SSH stays open from the home network ${homeNetwork}, on port 5822`);
      expect(read('inventory')).toMatch(new RegExp(`"fleet_home_network": (!unsafe )?"${homeNetwork}"`));
    });

    it('refuses while the network is not known', () => {
      const refusal = { ok: false, problem: expect.stringContaining('does not know the home network') as string };
      const close = (seen: string | null) =>
        startLockdown(database, { machineId, mayRestart: false, homeNetwork: seen }, options());
      expect(close(null)).toEqual(refusal);
      expect(publicSsh()).toMatchObject({ homeNetwork: null, problem: refusal.problem });
      // In two networks, and the primary address says nothing about either.
      addHomeAddress('192.168.1.77');
      addHomeAddress('192.168.2.77');
      expect(close(homeNetwork)).toEqual(refusal);
      expect(database.select().from(job).all()).toEqual([]);
    });

    it('refuses another network than the one that the owner saw', () => {
      addHomeAddress('192.168.1.77', true);
      for (const seen of [null, '192.168.2.0/24', '0.0.0.0/0']) {
        expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: seen }, options())).toEqual({
          ok: false,
          problem: expect.stringContaining(`is ${homeNetwork} now`) as string,
        });
      }
    });

    it('changes nothing when the machine has moved to another network since', async () => {
      addHomeAddress('192.168.1.77', true);
      foundOnMachine(['192.168.50.4', 'eth0'], [tailnetAddress, 'tailscale0']);
      const { state, note } = await closeAtHome();
      expect(state).toBe('failed');
      expect(note).toContain('is 192.168.50.0/24 now');
      expect(note).toContain('Nothing was changed');
      expect(has('tags')).toBe(false);
      const [first] = database.select().from(job).all();
      expect(runJobAgain(database, { jobId: first?.id ?? '', login: null, tryAnyway: false }, options())).toMatchObject(
        { ok: false, problem: expect.stringContaining('is 192.168.50.0/24 now') as string },
      );
    });

    it('changes nothing when the machine cannot say its addresses', async () => {
      addHomeAddress('192.168.1.77', true);
      set('audit.json', JSON.stringify({ schema_version: 1, sections: { network: {} } }));
      const { state, note } = await closeAtHome();
      expect(state).toBe('failed');
      expect(note).toContain('could not read the addresses');
      expect(has('tags')).toBe(false);
    });

    it('keeps the confirmed network for the roles while the machine is closed, whatever is primary by then', async () => {
      addHomeAddress('192.168.1.77', true);
      expect((await closeAtHome()).state).toBe('succeeded');
      database.update(machineAddress).set({ isPrimary: false }).where(eq(machineAddress.address, '192.168.1.77')).run();
      addHomeAddress('192.168.122.1', true);
      expect(publicSsh()?.homeNetwork?.network).toBe('192.168.122.0/24');
      expect(findNetworkForRoles(database, machineId)).toEqual({ network: homeNetwork, problem: null });
      // The same while Fleet does not know whether it is closed.
      forgetLockdownState(database, machineId);
      expect(findNetworkForRoles(database, machineId)).toEqual({ network: homeNetwork, problem: null });
      // An open machine loses no way in, so there the newest one counts.
      saveLockdownState(database, machineId, { isLockedDown: false, since: null });
      expect(findNetworkForRoles(database, machineId)).toEqual({ network: '192.168.122.0/24', problem: null });
    });

    it('stops other jobs after a lockdown for another network that did not end, until it is done again', async () => {
      addHomeAddress('192.168.1.77', true);
      expect((await closeAtHome()).state).toBe('succeeded');
      const moved = '192.168.50.0/24';
      foundOnMachine(['192.168.50.4', 'eth0'], [tailnetAddress, 'tailscale0']);
      database.delete(machineAddress).where(eq(machineAddress.address, '192.168.1.77')).run();
      addHomeAddress('192.168.50.4', true);
      const id = start(false, moved);
      expect(findNetworkForRoles(database, machineId)).toEqual({ network: homeNetwork, problem: null });
      // Cancelled just after the machine had accepted the confirmation.
      await runNext();
      database.update(job).set({ status: 'cancelled' }).where(eq(job.id, id)).run();
      expect(findNetworkForRoles(database, machineId)).toMatchObject({
        network: null,
        problem: expect.stringContaining('Check it now') as string,
      });
      start(false, moved);
      await runNext();
      expect(findNetworkForRoles(database, machineId)).toEqual({ network: moved, problem: null });
    });
  });

  it('never leaves a network open on a rented machine', async () => {
    database
      .insert(machineAddress)
      .values({
        machineId,
        address: '10.0.0.5',
        prefix: 24,
        isPrimary: true,
        family: 'ipv4',
        scope: 'private',
        source: 'detected',
        firstSeenAt: new Date(),
      })
      .run();
    expect(publicSsh()?.homeNetwork).toBeNull();
    expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: '10.0.0.0/24' }, options())).toEqual({
      ok: false,
      problem: expect.stringContaining('unknown now') as string,
    });
    await lockDown();
    expect(read('inventory')).toMatch(/"fleet_home_network": (!unsafe )?""/);
  });

  it('shows the command for the machine that Fleet runs on', () => {
    changeMachine({ isCentral: true });
    saveLockdownState(database, machineId, { isLockedDown: false, since: null });
    expect(publicSsh()).toMatchObject({
      state: 'open',
      command: './bootstrap/install.sh --lockdown atlas',
      firstLogins: [],
    });
  });
});

it.each([
  ['bootstrap/install.sh', '$login_user'],
  ['docs/operations.md', 'ubuntu'],
])('gives the same command for the first login as %s', (file, username) => {
  expect(readFileSync(file, 'utf8')).toContain(turnOffCommand(username));
});

describe('turning off the first login', () => {
  const turnOff = (username = 'ubuntu') => turnOffFirstLogin(database, { machineId, username }, options());
  const run = async () => {
    const result = turnOff();
    if (!result.ok) throw new Error(result.problem);
    await runNext();
    return stepOf(result.jobId);
  };

  it('proves its own login before and after, and then forgets the user', async () => {
    set('result', 'armed');
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
    const { state, output } = await run();
    expect(state).toBe('succeeded');
    expect(output).toContain('turns it on again in 5 minutes');
    const kinds = read('ssh.log')
      .trim()
      .split('\n')
      .map((line) => (line.includes('sh -s') ? 'change' : 'proof'));
    expect(kinds).toEqual(['proof', 'change', 'proof', 'change', 'change']);
    // The name comes in as data and is in no command.
    expect(read('ssh.log')).not.toContain('ubuntu');
    // Nothing of the user is ended before its own login is proven, because no undo brings that back.
    expect(read('script')).toContain('terminate-user');
    expect(publicSsh()?.firstLogins).toEqual([]);
    expect(turnOff()).toMatchObject({ ok: false });
  });

  it.each(['root', adminUser, 'nobody'])('refuses %s', (username) => {
    expect(turnOff(username)).toMatchObject({ ok: false });
  });

  it('is refused on a TrueNAS system, also when Fleet had set the machine up before', () => {
    changeMachine({ primaryRoleId: database.select().from(role).where(eq(role.code, 'nas')).get()?.id });
    expect(turnOff()).toEqual({ ok: false, problem: expect.stringContaining('only watches a TrueNAS system') });
  });

  it('refuses while Fleet has no working login of its own', () => {
    database.update(sshAccess).set({ status: 'unreachable' }).where(eq(sshAccess.username, adminUser)).run();
    expect(turnOff()).toEqual({ ok: false, problem: expect.stringContaining('could be the only way in') });
  });

  it('changes nothing when sudo does not work', async () => {
    set('no-sudo');
    expect((await run()).state).toBe('failed');
    expect(has('script')).toBe(false);
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
  });

  it('leaves the undo armed when its login does not work afterwards', async () => {
    set('result', 'armed');
    set('break-sudo');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('turns ubuntu on again within 5 minutes');
    // Only the script that turns the user off was sent, not the one that stops the undo.
    expect(read('ssh.log').match(/sh -s/g)).toHaveLength(1);
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
  });

  it('says that the user comes back when the disk is full after the change', async () => {
    set('result', 'armed');
    fillLoginTable(() => has('script'));
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain(jobDiskFullProblem);
    expect(note).toContain('turns ubuntu on again within 5 minutes');
    expect(read('ssh.log').match(/sh -s/g)).toHaveLength(1);
  });

  it.each([
    ['result=armed', 'If ubuntu was turned off before that, the machine turns it on again within 5 minutes'],
    ['result=on', 'ubuntu stays turned off, or the machine turns it on again within 5 minutes'],
    ['result=stopped', 'ubuntu is turned off, but some of its programs may still run'],
  ])('says what the machine can do when the answer with %s is lost', async (answer, consequence) => {
    set('result', 'armed');
    set('lose-answer', answer);
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain(consequence);
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
  });

  it('explains what the machine does when the worker was killed', () => {
    const result = turnOff();
    if (!result.ok) throw new Error(result.problem);
    killWorker(result.jobId);
    expect(stepOf(result.jobId).output).toContain('turns it on again by itself');
  });

  it('keeps the user in the list when the machine has turned it on again', async () => {
    set('result', 'armed');
    set('kept', 'on');
    expect((await run()).state).toBe('failed');
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
  });

  it('names what goes on, and how to turn the user on again as it was', async () => {
    set('result', 'armed');
    set('stopped', 'lingering=yes\nservices=shop.service \nresult=stopped\n');
    const { output } = await run();
    expect(output).toContain('not of the user: shop.service');
    expect(output).toContain(`${turnOnCommand('ubuntu')} && sudo loginctl enable-linger ubuntu`);
  });

  it('fails when a program of the user does not stop', async () => {
    set('result', 'armed');
    set('stopped', 'lingering=yes\n');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('some of its programs may still run');
    expect(publicSsh()?.firstLogins).toEqual(['ubuntu']);
  });

  it('ends every program of the user except the services of the machine, and remembers the lingering', async () => {
    set('result', 'armed');
    await run();
    const programsOfUser = ['user@1000.service', 'session-3.scope', 'shop.service'].map((unit) => {
      const program = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      onTestFinished(() => void program.kill());
      return { unit, pid: program.pid ?? 0, program };
    });
    const stand = {
      id: 'echo 1000',
      loginctl: `echo "$*" >> "$here/loginctl.log"; if [ "$1" = disable-linger ]; then rm "$here/lib/systemd/linger/$2"; fi`,
      pgrep: `found=1; for process in ${programsOfUser.map(({ pid }) => pid).join(' ')}; do if kill -0 $process 2> /dev/null; then echo $process; found=0; fi; done; exit $found`,
      ps: `if [ "$2" = stat= ]; then exec /bin/ps -o stat= -p "$4"; fi; case "$* " in ${programsOfUser.map(({ pid, unit }) => `*" ${pid} ") echo ${unit} ;;`).join(' ')} esac`,
      systemctl: `if [ "$5" = shop.service ]; then echo ubuntu; fi`,
      sleep: ':',
    };
    for (const [name, script] of Object.entries(stand)) {
      set(name, `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
      chmodSync(join(fakes, name), 0o700);
    }
    mkdirSync(join(fakes, 'lib/systemd/linger'), { recursive: true });
    set('lib/systemd/linger/ubuntu');
    // The first line of the input is the name.
    const script = read('script').slice('ubuntu\n'.length).replaceAll('/var/lib/', `${fakes}/lib/`);
    const stop = () => execFileSync('sh', ['-s', '--', 'ubuntu'], { input: script, encoding: 'utf8' });

    expect(stop()).toBe('lingering=yes\nservices=shop.service \nresult=stopped\n');
    expect(read('loginctl.log')).toBe('disable-linger ubuntu\nterminate-user ubuntu\n');
    // The second time finds the lingering already off, and still knows that it was on.
    expect(stop()).toBe('lingering=yes\nservices=shop.service \nresult=stopped\n');
    expect(read('loginctl.log').match(/disable-linger/g)).toHaveLength(1);
    await vi.waitFor(() =>
      expect(programsOfUser.map(({ program }) => program.signalCode)).toEqual(['SIGKILL', 'SIGKILL', null]),
    );
  });

  it('refuses a user that is the admin user under another name', async () => {
    set('result', 'needed');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('would lock you out');
  });
});
