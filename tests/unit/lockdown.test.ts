import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { recordEvent } from '../../src/server/events/events';
import {
  event,
  job,
  jobStep,
  machine,
  machineAddress,
  role,
  sshAccess,
  snapshot,
} from '../../src/server/database/schema';
import {
  cancelJob,
  runJobAgain,
  startLockdown,
  startUpdates,
  turnOffFirstLogin,
} from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs, interruptedNote } from '../../src/server/jobs/claimJob';
import { readJob } from '../../src/server/jobs/readJobs';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { applyDetection } from '../../src/server/detection/applyDetection';
import { findNetworkForRoles } from '../../src/server/machines/homeNetwork';
import {
  forgetLockdownState,
  readLockdownState,
  saveDetectedLockdown,
  saveUnfinishedCheck,
  saveClosedAgain,
  saveLockdownState,
} from '../../src/server/ssh/lockdownState';
import { readPublicSsh } from '../../src/server/ssh/publicSsh';
import { readPublicSshHistory } from '../../src/server/ssh/publicSshHistory';
import { turnOffCommand, turnOnCommand } from '../../src/server/ssh/userCommands';
import { jobDiskFullProblem, type JobType } from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { listMachines } from '../../src/server/machines/listMachines';
import { lookAtLockedMachines } from '../../src/worker/lockdown/lookFromOutside';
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
 * The log is written with `printf`, because `echo` of dash, the `sh` of Debian and Ubuntu, breaks a command with `\n` in it into two lines.
 */
const programs = {
  ssh: `for command; do :; done
case " $* " in *" ${tailnetAddress} "*) way=tailnet ;; *) way=public ;; esac
printf '%s\\n' "$way $command" >> "$here/ssh.log"
if [ $way = tailnet ] && [ -e "$here/cut-tailnet" ] && [ -e "$here/changed" ]; then echo 'Connection timed out' >&2; exit 255; fi
if [ -e "$here/slow" ] && [ -e "$here/changed" ]; then sleep 30; fi
undo() { rm -f "$here/armed"; echo "{\\"finished_at\\":\\"2026-12-30T08:15:00Z\\",\\"result\\":\\"$(cat "$here/undo-result" 2> /dev/null || echo restored)\\"}" > "$here/last-run"; }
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
    if grep -q END_OF_FLEET_AUDIT "$here/script"; then cat "$here/audit.json" 2> /dev/null || cat "$here/closed.json"; exit; fi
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
if [ ! -e "$here/mark" ] || [ -e "$here/undo-result" ]; then echo "$(cat "$here/undo-after" 2> /dev/null || echo 9)" > "$here/armed"; fi
if [ -e "$here/cancel-undo" ]; then rm "$here/armed"; fi
if [ -e "$here/break-sudo-with-the-role" ]; then touch "$here/no-sudo"; fi
echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":1}}}'`,
};

const known = (value: unknown) => ({ status: 'known', value });
const unread = { status: 'unknown', reason: 'timed out' };
interface Opening {
  family: 'ipv4' | 'ipv6';
  rule: string;
  source: string | null;
}
const ufwRule = (values: Record<string, string>) => ({
  action: 'allow',
  direction: 'in',
  protocol: 'tcp',
  from_address: '0.0.0.0/0',
  interface_in: null,
  comment: '',
  ...values,
});
/** What fleet-audit says about SSH and the firewall. Null for a part that it could not read. */
const sshSections = (
  ports: number[] | null = [5822],
  openings: Opening[] | null = [],
  portsAtStart: number[] | null = [5822],
) => ({
  ssh: {
    listening: ports
      ? known([{ address: '127.0.0.1', port: 6010 }, ...ports.map((port) => ({ address: '0.0.0.0', port }))])
      : unread,
    ...(portsAtStart && { at_next_start: known([{ unit: 'ssh.service', ports: portsAtStart }]) }),
  },
  firewall: {
    ssh_openings: openings ? known(openings) : unread,
    ufw_rules: known({
      rules: [
        ufwRule({ interface_in: 'tailscale0', to_port: 'any', comment: 'fleet' }),
        ufwRule({ to_port: '443', comment: 'fleet' }),
        ufwRule({ to_port: '2322' }),
        ufwRule({ to_port: '8000:8002,9000' }),
        ufwRule({ to_port: '53', protocol: 'udp' }),
        ufwRule({ to_port: '3306', from_address: '192.0.2.77' }),
        ufwRule({ to_port: '3307', action: 'deny' }),
      ],
    }),
  },
});
/** The addresses are the ones that Fleet knows, unless the sections say others. */
const auditOf = (sections: Record<string, unknown>) => ({
  schema_version: 1,
  sections: { network: { addresses: known(listKnownAddresses()) }, ...sections },
});
const listKnownAddresses = () =>
  database
    .select()
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.status, 'active')))
    .all()
    .map(({ address, family, scope }) => ({
      address,
      family,
      interface: scope === 'tailnet' ? 'tailscale0' : 'eth0',
      scope: scope === 'lan' ? 'private' : scope,
      prefix_length: family === 'ipv4' ? 24 : 64,
    }));

const { answers } = vi.hoisted(() => ({
  answers: { probe: (_host: string, _port: number): PortAnswer => 'silent', sshBehind: [] as number[] },
}));
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => ({
  ...(await importOriginal()),
  probePort: (host: string, port: number) => Promise.resolve(answers.probe(host, port)),
  probeSshBanner: (_host: string, port: number) => Promise.resolve(answers.sshBehind.includes(port)),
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
  fakes = createTemporaryDirectory();
  for (const [name, script] of Object.entries(programs)) {
    set(name, `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
    chmodSync(join(fakes, name), 0o700);
  }
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  // Over the tailnet it always answers. From the internet only while it is open.
  answers.probe = (host) => (host === tailnetAddress || (!has('armed') && !has('mark')) ? 'open' : 'silent');
  answers.sshBehind = [];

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

const addPublicAddress = (address: string, family: 'ipv4' | 'ipv6') =>
  database
    .insert(machineAddress)
    .values({ machineId, address, family, scope: 'public', source: 'detected', firstSeenAt: new Date() })
    .run();

const options = () => ({ actor, settings });
async function runNext(stopping = new AbortController().signal) {
  const next = claimJob(database, Object.keys(jobDefinitions));
  if (!next) throw new Error('There is no job');
  await runJob(next, { database, settings, definitions: jobDefinitions, stopping });
}
const start = (mayRestart = false, homeNetwork: string | null = null) => {
  set('closed.json', JSON.stringify(auditOf(sshSections())));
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
  const step = readJob(database, jobId, settings)?.steps[0];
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
  database.$client.exec(
    `create trigger full_disk_for_jobs before update of parameters on job begin select check_space(); end`,
  );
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
    expect(commands.filter((command) => !command.startsWith('tailnet '))).toEqual([]);
    expect(read('inventory')).toMatch(/"fleet_lockdown_reboot": false.*"fleet_rollback_minutes": 5/);
    expect(output).toContain("Without Fleet's confirmation, it runs in 4 min 12 s");
    expect(output).toContain(`port 22 of ${publicAddress} no longer responds`);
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
      return host === tailnetAddress || seen.length < 12 ? 'silent' : 'open';
    };
    const id = await lockDown();
    const { state, note, output } = stepOf(id);
    expect(state).toBe('failed');
    expect(note).toContain('could not connect to port 5822');
    expect(note).toContain('restored its firewall and SSH settings at 2026-12-30T08:15:00Z');
    expect(output).toContain('Its undo runs by itself');
    expect(read('ssh.log')).not.toContain('confirm');
    expect(has('mark')).toBe(false);
    expect(publicSsh()).toMatchObject({ state: 'open' });
  });

  describe('on a machine that joined the tailnet with a command, so that Fleet has no login for its public addresses', () => {
    const publicIpv6 = '2001:db8::10';
    const publicWays = () =>
      database
        .select()
        .from(sshAccess)
        .where(eq(sshAccess.machineId, machineId))
        .all()
        .filter(({ host }) => host !== tailnetAddress);
    const passTime = () => {
      let time = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => (time += 5000));
      onTestFinished(() => void vi.restoreAllMocks());
    };

    beforeEach(() => {
      database.delete(sshAccess).where(eq(sshAccess.host, publicAddress)).run();
      addPublicAddress(publicIpv6, 'ipv6');
      set('cut-tailnet');
      set('undo-after', '0');
      answers.probe = (host) => (host === tailnetAddress || has('armed') ? 'silent' : 'open');
      // Nothing can ask the machine while it is closed, and its undo runs by itself.
      const probe = answers.probe;
      let probes = 0;
      answers.probe = (host, port) => {
        if (has('changed') && has('armed') && ++probes > 6) {
          rmSync(join(fakes, 'armed'));
          set('last-run', '{"finished_at":"2026-12-30T08:15:00Z","result":"restored"}');
        }
        return probe(host, port);
      };
    });

    it('sees the undo there, on each address and both ports', async () => {
      const payload = { history: 'never_closed' };
      database
        .insert(snapshot)
        .values({ machineId, integration: 'public_ssh_history', payload, fetchedAt: new Date() })
        .run();
      const { state, note, output } = stepOf(await lockDown());
      expect(state).toBe('failed');
      expect(note).toContain('restored its firewall and SSH settings at 2026-12-30T08:15:00Z, so you can log in');
      expect(readPublicSshHistory(database, machineId)).toBe('never_closed');
      for (const host of [publicAddress, publicIpv6]) {
        for (const port of [22, 5822]) expect(output).toContain(`port ${port} of ${host}`);
      }
      expect(output.split('Responding again: ')[1]?.split('\n')[0]?.split(', ')).toHaveLength(4);
      expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22, 5822] });
    });

    const answerPublicLogins = (answer: string, port = '') =>
      set(
        'ssh',
        read('ssh').replace(
          '\nif [ -e "$here/slow" ]',
          `\nif [ $way = public ] && case "$*" in *"${port}"*) true;; *) false;; esac; then echo '${answer}' >&2; exit 255; fi$&`,
        ),
      );

    it('tries port 22 also when the setup has logged in there as the admin user', async () => {
      const saved = database.select().from(sshAccess).where(eq(sshAccess.port, 5822)).get();
      if (!saved) throw new Error('There is no login over the tailnet');
      database
        .insert(sshAccess)
        .values({ ...saved, id: 'first-login', host: publicAddress, port: 22 })
        .run();
      passTime();
      const probe = answers.probe;
      answers.probe = (host, port) => {
        const answer = probe(host, port);
        return host === publicAddress && port === 22 ? answer : 'silent';
      };
      expect(stepOf(await lockDown()).note).toContain('restored its firewall and SSH settings');
    });

    it('still tries port 5822 when another SSH server answers on port 22', async () => {
      passTime();
      answerPublicLogins('Host key verification failed.', '-p 22 ');
      database.delete(machineAddress).where(eq(machineAddress.address, publicIpv6)).run();
      const probe = answers.probe;
      // While the machine is closed, only the other server answers.
      answers.probe = (host, port) => {
        const answer = probe(host, port);
        return host === publicAddress && port === 22 ? 'open' : answer;
      };
      expect(stepOf(await lockDown()).note).toContain('restored its firewall and SSH settings');
    });

    it.each([
      // Each port can belong to another server, but a refusal comes from the machine itself.
      ['Host key verification failed.', 4],
      ['Permission denied (publickey).', 1],
    ])('trusts no answer without its login, and does not repeat it: %s', async (answer, count) => {
      passTime();
      answerPublicLogins(answer);
      const { state, note } = stepOf(await lockDown());
      expect(state).toBe('failed');
      expect(note).toContain('could not see whether the machine has undone the change');
      expect(note).toContain(`the internet can reach port 22 of ${publicAddress}`);
      // A row would be a warning about the fingerprint that nothing takes away again.
      expect(publicWays()).toEqual([]);
      const logins = read('ssh.log')
        .split('\n')
        .filter((line) => line.startsWith('public'));
      expect(logins).toHaveLength(count);
      expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22, 5822] });
    });
  });

  it.each([
    ['open', `The internet can still reach port 22 of ${publicAddress}`],
    [
      'refused',
      `Connections from outside to port 22 of ${publicAddress} and port 5822 of ${publicAddress} were refused, so something responds there`,
    ],
  ] as const)('confirms nothing while the internet still gets an answer: %s', async (answer, message) => {
    set('undo-after', '2');
    answers.probe = (host) => (host === tailnetAddress ? 'open' : answer);
    const id = await lockDown();
    expect(stepOf(id).note).toContain(message);
    expect(read('ssh.log')).not.toContain('confirm');
    expect(has('mark')).toBe(false);
  });

  it('says so when it cannot look from outside', async () => {
    answers.probe = (host) => (host === tailnetAddress ? 'open' : 'no_route');
    expect(stepOf(await lockDown())).toMatchObject({
      state: 'succeeded',
      output: expect.stringContaining(`has no route to port 22 of ${publicAddress}`),
    });
  });

  it('gives all reasons of the role when it refuses', async () => {
    set('refuse');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain(
      'Nothing was changed. Tailscale does not start at boot. The machine is in the same state as before',
    );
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
      // Fleet reads twice what the machine says, and asks both ports each time. What follows is the look from outside.
      return host === publicAddress && has('mark') && publicProbesAfterwards++ < 4 ? 'open' : 'silent';
    };
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('could not connect to port 5822');
    expect(note).toContain("locked down nevertheless: Fleet's confirmation reached it at 2026-12-30T08:09:00Z");
    expect(read('ssh.log')).not.toContain('confirm');
    expect(database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all()).toEqual([]);
  });

  it('does not call a machine closed that the internet reaches', async () => {
    await lockDown();
    expect(publicSsh()).toMatchObject({ state: 'closed', problem: null, checkedAt: expect.any(String) });
    answers.probe = () => 'open';
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('can still reach port 22');
    expect(note).toContain('A rule that Fleet did not find lets the internet in');
    expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22, 5822], closedSince: null });
  });

  describe('when the check of the role fails on a machine that remembers its lockdown', () => {
    const publicIpv6 = '2001:db8::10';
    const rule = '-A ufw6-before-input -i eth0 -p tcp -m tcp --dport 5822 -j ACCEPT';
    const opening: Opening = { family: 'ipv6', rule, source: null };
    beforeEach(async () => {
      await lockDown();
      expect(publicSsh()?.state).toBe('closed');
      set('refuse');
    });
    const checkAgain = async (sections: Record<string, unknown>, probe: (port: number, host: string) => PortAnswer) => {
      set('audit.json', JSON.stringify(auditOf(sections)));
      answers.probe = (host, port) => (host === tailnetAddress ? 'open' : probe(port, host));
      const step = stepOf(await lockDown());
      expect(step.state).toBe('failed');
      return step.note;
    };

    it.each([
      ['the usual port, all silent', [5822], [], () => 'silent', 'unknown', [], 'this check did not finish'],
      ['SSH turned off, all silent', [], [], () => 'silent', 'unknown', [], 'this check did not finish'],
      [
        'the usual port, but it answers',
        [5822],
        [],
        (port) => (port === 5822 ? 'open' : 'silent'),
        'open',
        [5822],
        'A rule that Fleet did not find',
      ],
      ['the usual port, refused', [5822], [], () => 'refused', 'unknown', [], 'or a firewall rejects them itself'],
      ['the usual port, no way to ask', [5822], [], () => 'no_route', 'unknown', [], 'this check did not finish'],
      [
        'another port that answers',
        [443, 5822],
        [],
        (port) => (port === 443 ? 'open' : 'silent'),
        'open',
        [443],
        'port 443 of 192.0.2.10',
      ],
      ['another port, silent', [443, 5822], [], () => 'silent', 'unknown', [], 'also listens on port 443'],
      ['another port, no way to ask', [443, 5822], [], () => 'no_route', 'unknown', [], 'also listens on port 443'],
      ['a rule, silent', [5822], [opening], () => 'silent', 'unknown', [], `IPv6: ${rule}`],
      ['a rule, no way to ask', [5822], [opening], () => 'no_route', 'unknown', [], `IPv6: ${rule}`],
      [
        'a rule, and it answers',
        [5822],
        [opening],
        (port) => (port === 5822 ? 'open' : 'silent'),
        'open',
        [5822],
        `IPv6: ${rule}`,
      ],
      ['no answer about ports, all silent', null, [], () => 'silent', 'unknown', [], 'did not report which ports'],
      ['no answer about rules, all silent', [5822], null, () => 'silent', 'unknown', [], 'did not report which ports'],
      [
        'no answer about ports, 22 answers',
        null,
        [],
        (port) => (port === 22 ? 'open' : 'silent'),
        'open',
        [22],
        'A rule that Fleet did not find',
      ],
    ] as [string, number[] | null, Opening[] | null, (port: number) => PortAnswer, string, number[], string][])(
      '%s',
      async (_name, sshPorts, openings, probe, state, openPorts, note) => {
        expect(await checkAgain(sshSections(sshPorts, openings), probe)).toContain(note);
        expect(publicSsh()).toMatchObject({ state, openPorts });
        expect(publicSsh()?.finding ?? '').not.toContain('listened on no other port');
      },
    );

    it('asks the ports for other services too, and keeps what the check said', async () => {
      answers.sshBehind = [443];
      await checkAgain(sshSections([5822]), () => 'silent');
      expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [443] });
      answers.sshBehind = [];
      const note = await checkAgain(sshSections([5822]), () => 'silent');
      expect(publicSsh()?.state).toBe('unknown');
      const reason = note?.split('. ')[0] ?? 'no reason';
      expect(publicSsh()?.finding).toContain(reason);
      saveDetectedLockdown(
        database,
        { id: machineId, hosting: 'provider' },
        {
          isLockedDown: true,
          configuredPorts: [5822],
          sshPorts: [5822],
          openings: [],
          portsAtStart: [5822],
          publicPorts: [],
          hasUnread: false,
          since: readLockdownState(database, machineId)?.since ?? null,
        },
        new Date(),
      );
      expect(publicSsh()?.state).toBe('unknown');
    });

    it('asks every port that the machine names, over IPv4 and IPv6', async () => {
      addPublicAddress(publicIpv6, 'ipv6');
      const asked: string[] = [];
      const note = await checkAgain(sshSections([443, 5822]), (port, host) => {
        asked.push(`${host} ${port}`);
        return host === publicIpv6 && port === 443 && asked.length > 4 ? 'open' : 'silent';
      });
      expect(asked).toContain(`${publicAddress} 443`);
      expect(note).toContain(`port 443 of ${publicIpv6}`);
      expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [443] });
    });
  });

  it.each([
    ['another port', sshSections([443, 5822]), 'also listens on port 443'],
    [
      'a rule',
      sshSections([5822], [{ family: 'ipv4', rule: '-P INPUT ACCEPT', source: null }]),
      'IPv4: -P INPUT ACCEPT',
    ],
    ['no answer about the ports', sshSections(null), 'does not report which ports SSH listens on'],
    ['no answer about the rules', sshSections([5822], null), 'does not report which ports SSH listens on'],
  ])('confirms nothing after the role succeeded with %s', async (_name, sections, problem) => {
    set('undo-after', '2');
    set('audit.json', JSON.stringify(auditOf(sections)));
    expect(stepOf(await lockDown())).toMatchObject({
      state: 'failed',
      note: expect.stringContaining(problem) as string,
    });
    expect(read('ssh.log')).not.toContain('confirm');
    expect(publicSsh()?.state).toBe('open');
  });

  describe('over both families', () => {
    const publicIpv6 = '2001:db8::10';
    type Seen = PortAnswer;
    it.each([
      ['silent', 'silent', 'succeeded', 'closed', null],
      [
        'silent',
        'no_route',
        'succeeded',
        'closed_unseen',
        'confirmed that it is closed over IPv4 (192.0.2.10). It has not been checked from outside over IPv6 (2001:db8::10)',
      ],
      [
        'no_route',
        'silent',
        'succeeded',
        'closed_unseen',
        'confirmed that it is closed over IPv6 (2001:db8::10). It has not been checked from outside over IPv4 (192.0.2.10)',
      ],
      ['no_route', 'no_route', 'succeeded', 'closed_unseen', 'over IPv4 (192.0.2.10) and IPv6 (2001:db8::10)'],
      ['silent', 'open', 'failed', 'open', null],
      ['silent', 'refused', 'failed', 'open', null],
      ['open', 'silent', 'failed', 'open', null],
      ['open', 'no_route', 'failed', 'open', null],
    ] as [Seen, Seen, string, string, string | null][])(
      'IPv4 %s and IPv6 %s',
      async (ipv4, ipv6, jobState, state, finding) => {
        set('undo-after', '2');
        addPublicAddress(publicIpv6, 'ipv6');
        answers.probe = (host) => {
          if (host === tailnetAddress || (!has('armed') && !has('mark'))) return 'open';
          return host === publicIpv6 ? ipv6 : ipv4;
        };
        const step = stepOf(await lockDown());
        expect(step.state).toBe(jobState);
        expect(publicSsh()?.state).toBe(state);
        if (finding) expect(publicSsh()?.finding).toContain(finding);
        else if (state === 'closed') expect(publicSsh()?.finding).toMatch(/^When the machine was last checked/);
        else expect(publicSsh()?.finding).toBeNull();
        const [closed] = database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all();
        if (state === 'closed') expect(closed?.message).toBe('SSH is closed to the internet');
        if (state === 'closed_unseen')
          expect(closed?.message).toContain('could not confirm that from outside over IPv');
      },
    );

    const unproven = `connections to IPv6 (${publicIpv6}) get no response`;
    const probeWithIpv6 = (ipv6: (isClosed: boolean) => PortAnswer) => {
      answers.probe = (host) => {
        const isClosed = has('armed') || has('mark');
        if (host === publicIpv6) return ipv6(isClosed);
        return host === tailnetAddress || !isClosed ? 'open' : 'silent';
      };
    };

    it('does not take silence for closed on an address that was silent before too', async () => {
      addPublicAddress(publicIpv6, 'ipv6');
      probeWithIpv6(() => 'silent');
      const { state, output } = stepOf(await lockDown());
      expect(state).toBe('succeeded');
      expect(output).toContain(`port 22 of ${publicIpv6} gets no response, and no earlier response is known`);
      expect(output).toContain(`port 22 of ${publicAddress} no longer responds`);
      const unseen = { state: 'closed_unseen', finding: expect.stringContaining(unproven) as string };
      expect(publicSsh()).toMatchObject(unseen);
      expect(publicSsh()?.finding).toContain(`confirmed that it is closed over IPv4 (${publicAddress})`);
      const [closed] = database.select().from(event).where(eq(event.type, 'public_ssh_closed')).all();
      expect(closed?.message).toContain('could not confirm that from outside over IPv6');
      // Neither a day nor another check makes the same silence a proof.
      await lookAtLockedMachines(database, new AbortController().signal);
      await lockDown();
      expect(publicSsh()).toMatchObject(unseen);
    });

    it('asks more than once before it takes a port for one that it cannot see', async () => {
      const { probe } = answers;
      let lost = 2;
      answers.probe = (host, port) =>
        host === publicAddress && port === 22 && lost-- > 0 ? 'silent' : probe(host, port);
      await lockDown();
      expect(publicSsh()?.state).toBe('closed');
    });

    it('asks a new address of the machine while it is still open', async () => {
      const other = { address: publicIpv6, family: 'ipv6', interface: 'eth0', scope: 'public', prefix_length: 64 };
      const id = start();
      const network = { addresses: known([...listKnownAddresses(), other]) };
      set('audit.json', JSON.stringify(auditOf({ ...sshSections(), network })));
      await runNext();
      expect(stepOf(id).output).toContain(`port 22 of ${publicIpv6} no longer responds`);
      expect(publicSsh()?.state).toBe('closed');
    });

    it('is not closed any more when a connection is refused in the daily look', async () => {
      await lockDown();
      answers.probe = () => 'refused';
      await lookAtLockedMachines(database, new AbortController().signal);
      expect(publicSsh()).toMatchObject({
        state: 'unknown',
        finding: expect.stringContaining(
          `port 22 of ${publicAddress} and port 5822 of ${publicAddress} were refused, so something responds there: either the firewall lets them through to a machine where nothing is listening, or a firewall rejects them itself. Fleet cannot tell which.`,
        ) as string,
      });
    });

    it('takes a refusal before the lockdown for an answer', async () => {
      addPublicAddress(publicIpv6, 'ipv6');
      probeWithIpv6((isClosed) => (isClosed ? 'silent' : 'refused'));
      await lockDown();
      expect(publicSsh()?.state).toBe('closed');
    });

    it('needs an earlier answer of each port, because a provider can drop one of them', async () => {
      const { probe } = answers;
      answers.probe = (host, port) => (host !== tailnetAddress && port === 22 ? 'silent' : probe(host, port));
      await lockDown();
      expect(publicSsh()?.state).toBe('closed_unseen');
    });

    it('stays closed when the machine is checked again, and not after an open machine was silent', async () => {
      await lockDown();
      const { output } = stepOf(await lockDown());
      expect(output).toMatch(/port 22 of 192\.0\.2\.10 does not respond\. It last did at 20/);
      expect(publicSsh()?.state).toBe('closed');
      rmSync(join(fakes, 'mark'));
      answers.probe = (host) => (host === tailnetAddress ? 'open' : 'silent');
      await lockDown();
      expect(publicSsh()?.state).toBe('closed_unseen');
    });

    it('does not know about a machine that was closed before Fleet first looked', async () => {
      set('mark', '{"locked_down": true, "confirmed_at": "2026-12-30T07:10:00Z"}');
      expect(stepOf(await lockDown()).state).toBe('succeeded');
      expect(publicSsh()).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('closed there before Fleet first checked') as string,
      });
    });

    it('is not closed any more when the machine gets an address in a family that nobody has asked', async () => {
      await lockDown();
      expect(publicSsh()?.state).toBe('closed');
      addPublicAddress(publicIpv6, 'ipv6');
      expect(publicSsh()).toMatchObject({ state: 'closed_unseen', closedSince: expect.any(String) as string });
    });

    it('asks an address that only the machine knows', async () => {
      const id = start();
      const { sections } = auditOf(sshSections());
      const other = { address: publicIpv6, family: 'ipv6', interface: 'eth0', scope: 'public', prefix_length: 64 };
      const network = { addresses: known([...listKnownAddresses(), other]) };
      set('audit.json', JSON.stringify(auditOf({ ...sections, network })));
      const isClosed = () => has('armed') || has('mark');
      answers.probe = (host) => (host === tailnetAddress || host === publicIpv6 || !isClosed() ? 'open' : 'silent');
      set('undo-after', '3');
      await runNext();
      expect(stepOf(id)).toMatchObject({
        state: 'failed',
        note: expect.stringContaining(`port 22 of ${publicIpv6}`) as string,
      });
      expect(publicSsh()?.state).toBe('open');
    });

    it('is not closed any more with a second address of the same family', async () => {
      await lockDown();
      addPublicAddress('192.0.2.11', 'ipv4');
      expect(publicSsh()).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('It has not been checked from outside over IPv4 (192.0.2.11)') as string,
      });
    });

    it('is not closed while the machine has an address that Fleet has under another one', async () => {
      const other = database.insert(machine).values({ kind: 'vps', name: 'app01' }).returning().get();
      const seenAt = new Date();
      const address = { address: '198.51.100.7', family: 'ipv4', scope: 'public', source: 'detected' } as const;
      database
        .insert(machineAddress)
        .values({ ...address, machineId: other.id, firstSeenAt: seenAt, lastSeenAt: seenAt })
        .run();
      const addresses = [...listKnownAddresses(), { ...address, interface: 'eth0', prefix_length: 32 }];
      const id = start();
      set('audit.json', JSON.stringify(auditOf({ ...sshSections(), network: { addresses: known(addresses) } })));
      await runNext();
      expect(stepOf(id)).toMatchObject({
        state: 'failed',
        note: expect.stringContaining('belongs to app01') as string,
      });
      expect(has('mark')).toBe(false);
      expect(publicSsh()?.state).not.toBe('closed');
    });

    it('does not know what an older version has seen', () => {
      saveLockdownState(database, machineId, { isLockedDown: true, since: '2026-12-30T08:10:00Z' });
      expect(publicSsh()?.state).toBe('closed_unseen');
    });

    it('says so when it knows no public address', async () => {
      database.delete(machineAddress).where(eq(machineAddress.address, publicAddress)).run();
      expect(stepOf(await lockDown()).state).toBe('succeeded');
      expect(publicSsh()).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('not know a public address') as string,
      });
    });
  });

  it.each([false, true])(
    'says that the undo is still armed, also when the last login fails: %s',
    async (failsAtLast) => {
      let time = Date.now();
      vi.spyOn(Date, 'now').mockImplementation(() => (time += 60_000));
      onTestFinished(() => void vi.restoreAllMocks());
      set('undo-after', '999');
      // Fleet watches for 20 minutes.
      let looks = 0;
      answers.probe = (host) => {
        if (has('armed') && host === tailnetAddress) looks += 1;
        return failsAtLast && looks > 3 ? 'silent' : 'open';
      };
      const { state, note } = stepOf(await lockDown());
      expect(state).toBe('failed');
      expect(note).toMatch(/When Fleet last logged in, at \S+Z, the undo on the machine was still armed/);
      if (!failsAtLast) expect(note).toContain(`From outside, the internet can reach port 22 of ${publicAddress}`);
      expect(note).not.toContain('could not see');
    },
  );

  it.each([
    ['before', 'no-sudo'],
    ['after', 'break-sudo-with-the-role'],
  ])('keeps the ports that were open when a new job reads the machine and fails %s the change', async (_, fault) => {
    saveUnfinishedCheck(database, machineId, 'It failed.', { openPorts: [22], hasLoggedIn: false });
    // The machine says that it is open, and then no login works. Nothing answers from outside any more.
    answers.probe = (host) => (host === tailnetAddress || !has('changed') ? 'open' : 'silent');
    let time = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (time += 5000));
    onTestFinished(() => void vi.restoreAllMocks());
    const lockdown = known({ locked_down: false, confirmed_at: null });
    set('audit.json', JSON.stringify(auditOf({ ...sshSections(), recovery: { lockdown } })));
    set(fault);
    expect(stepOf(await lockDown()).state).toBe('failed');
    const finding = expect.stringContaining('SSH was open at the last check that got a response') as string;
    expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22], finding });
  });

  it('says that the undo opened SSH because its copy was damaged', async () => {
    set('undo-after', '9');
    answers.probe = (host) => {
      if (has('armed') && has('changed')) {
        rmSync(join(fakes, 'armed'));
        set('last-run', '{"finished_at":"2026-12-30T08:15:00Z","result":"incomplete","saved_state":"damaged"}');
      }
      return host === tailnetAddress || !has('changed') || has('last-run') ? 'open' : 'silent';
    };
    expect(stepOf(await lockDown()).note).toContain('at 2026-12-30T08:15:00Z it opened SSH instead');
    expect(publicSsh()?.state).toBe('open');
  });

  it('does not stay closed when Fleet cannot log in for another check', async () => {
    await lockDown();
    expect(publicSsh()?.state).toBe('closed');
    // As after fleet-restore-ssh on a machine without its tailnet.
    set('cut-tailnet');
    expect(stepOf(await lockDown()).state).toBe('failed');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('does not stay closed when another check is cancelled', async () => {
    await lockDown();
    set('slow');
    const id = start();
    const running = runNext();
    await vi.waitFor(() => expect(readPublicSsh(database, machineId, settings)?.state).toBe('unknown'), 5000);
    cancelJob(database, id, options());
    await running;
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('notices once a day that SSH answers from outside again', async () => {
    await lockDown();
    const proven = publicSsh();
    const look = () => lookAtLockedMachines(database, new AbortController().signal);
    await look();
    expect(publicSsh()).toEqual(proven);
    answers.probe = (_host, port) => (port === 5822 ? 'open' : 'silent');
    await look();
    expect(publicSsh()).toMatchObject({
      state: 'open',
      openPorts: [5822],
      finding: expect.stringMatching(
        /undone its last change by itself.*fleet-restore-ssh.*"Close public SSH" closes it again/,
      ) as string,
    });
    expect(publicSsh()?.finding).not.toContain('Check it now');
    // Then the page has no button.
    const withoutAdmin = readPublicSsh(database, machineId, { ...settings, FLEET_ADMIN_USER: undefined });
    expect(withoutAdmin?.problem).toBeTruthy();
    expect(withoutAdmin?.finding).toContain('undone its last change by itself');
    expect(withoutAdmin?.finding).not.toContain('Close public SSH');
  });

  it('does not say that a machine was locked down when its first check never ended', async () => {
    set('no-sudo');
    await lockDown();
    answers.probe = (_host, port) => (port === 5822 ? 'open' : 'silent');
    await lookAtLockedMachines(database, new AbortController().signal);
    expect(publicSsh()).toMatchObject({
      state: 'open',
      finding: expect.stringContaining('The last check did not finish') as string,
    });
    expect(publicSsh()?.finding).not.toContain('was locked down');
  });

  it('names the ports that others may reach, and asks them for an SSH server every day', async () => {
    const { output } = stepOf(await lockDown());
    expect(output).toContain("by Fleet's rules: 443. By other rules: 2322, 8000, 8001, 8002, 9000");
    expect(publicSsh()?.state).toBe('closed');
    answers.sshBehind = [2322, 3306];
    await lookAtLockedMachines(database, new AbortController().signal);
    expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [2322] });
  });

  it('is not closed while an SSH server answers behind a rule for something else', async () => {
    await lockDown();
    answers.sshBehind = [2322];
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('The internet can reach an SSH server on port 2322 of 192.0.2.10');
    expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [2322] });
  });

  it('is not closed when the machine could not say what a restart opens, or which ports UFW lets in', async () => {
    await lockDown();
    const sections = sshSections();
    const unreadable = { status: 'unknown', reason: 'timeout' };
    const failures = [
      { ...sections, ssh: { ...sections.ssh, at_next_start: unreadable } },
      { ...sections, firewall: { ...sections.firewall, ufw_rules: unreadable } },
    ];
    for (const one of failures) {
      set('audit.json', JSON.stringify(auditOf(one)));
      expect(stepOf(await lockDown()).state).toBe('failed');
      expect(publicSsh()?.state).toBe('unknown');
    }
  });

  it('stays unknown after a check that could not begin, whatever the machine says later', async () => {
    await lockDown();
    set('cut-tailnet');
    expect(stepOf(await lockDown()).state).toBe('failed');
    saveDetectedLockdown(
      database,
      { id: machineId, hosting: 'provider' },
      {
        isLockedDown: true,
        since: '2026-12-30T08:09:00Z',
        configuredPorts: [5822],
        sshPorts: [5822],
        openings: [],
        portsAtStart: [5822],
        publicPorts: [],
        hasUnread: false,
      },
      new Date(),
    );
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('is not closed when a restart starts another SSH server', async () => {
    await lockDown();
    set('audit.json', JSON.stringify(auditOf(sshSections([5822], [], [2322, 5822]))));
    expect(stepOf(await lockDown()).note).toContain('After the next restart SSH also listens on port 2322');
    expect(publicSsh()?.state).toBe('unknown');
  });

  it('does not write over what a check has found meanwhile', async () => {
    await lockDown();
    answers.probe = () => {
      forgetLockdownState(database, machineId);
      return 'open';
    };
    await lookAtLockedMachines(database, new AbortController().signal);
    expect(publicSsh()?.state).toBe('unknown');
  });

  describe('what the daily look at the machine changes', () => {
    const since = '2026-12-30T08:10:00Z';
    const rule: Opening = { family: 'ipv6', rule: '-A INPUT -j ACCEPT', source: null };
    const detect = (ports: number[] | null, openings: Opening[] | null = [], isLockedDown = true) => {
      const lockdown = known({ locked_down: isLockedDown, confirmed_at: isLockedDown ? since : null });
      const audit = auditOf({ ...sshSections(ports, openings), recovery: { lockdown } });
      expect(applyDetection(database, { machineId, audit })).toMatchObject({ ok: true });
      return publicSsh();
    };

    it('never makes it closed, because nobody has looked from outside', () => {
      expect(detect([5822])).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('It has not been checked from outside over IPv4') as string,
      });
    });

    it('keeps what was proven, with the time of the proof', async () => {
      await lockDown();
      const proven = publicSsh();
      expect(detect([5822])).toEqual(proven);
      expect(proven?.state).toBe('closed');
    });

    it.each([
      [[443, 5822], [], 'also listens on port 443'],
      [[5822], [rule], 'IPv6: -A INPUT -j ACCEPT'],
      [null, [], null],
      [[5822], null, null],
    ] as [number[] | null, Opening[] | null, string | null][])(
      'takes it back when SSH listens on %o with the rules %o',
      async (ports, openings, finding) => {
        await lockDown();
        const found = detect(ports, openings);
        expect(found?.state).toBe('unknown');
        if (finding) expect(found?.finding).toContain(finding);
        // What let SSH in is gone, but nobody has looked from outside since.
        expect(detect([5822])?.state).toBe('closed_unseen');
      },
    );

    it('keeps a port that answered open until somebody looks again', () => {
      saveLockdownState(database, machineId, { isLockedDown: true, since, openPorts: [443], unexpectedPorts: [443] });
      for (const ports of [[443, 5822], null, [5822]]) {
        expect(detect(ports)).toMatchObject({ state: 'open', openPorts: [443] });
      }
      expect(detect([22, 5822], [], false)).toMatchObject({ state: 'open', openPorts: [22, 5822] });
    });

    describe('after SSH answered from outside', () => {
      const look = () => lookAtLockedMachines(database, new AbortController().signal);
      const looked = (answer: PortAnswer) => [22, 5822].map((port) => ({ host: publicAddress, port, answer }));
      const evidence = (openings: Opening[] | null = []) => ({
        isLockedDown: true,
        since,
        configuredPorts: [5822],
        sshPorts: [5822],
        openings,
        portsAtStart: [5822],
        publicPorts: [],
        hasUnread: false,
      });
      const saveClosed = (answer: PortAnswer, openings?: Opening[] | null) => {
        const target = { id: machineId, hosting: 'provider' } as const;
        saveClosedAgain(database, target, evidence(openings), looked(answer), new Date());
        return publicSsh();
      };
      const reasons = () => listMachines(database).find(({ id }) => id === machineId)?.reasons;

      beforeEach(async () => {
        await lockDown();
        answers.probe = () => 'open';
        await look();
        expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22, 5822] });
        expect(reasons()).toContain('SSH is open to the internet');
      });

      it('never calls the old answer the present one when a later look is silent, and does not call it closed', async () => {
        answers.probe = () => 'silent';
        await look();
        expect(publicSsh()).toMatchObject({ state: 'unknown', openPorts: [] });
        expect(publicSsh()?.finding).toContain('was open to the internet on ports 22 and 5822');
        expect(reasons()).toContain('SSH was open to the internet, and no longer responds');
        answers.probe = () => 'open';
        await look();
        expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [22, 5822] });
        expect(reasons()).toContain('SSH is open to the internet');
      });

      it('says what the machine had said before, when a later look is silent', async () => {
        detect([5822], [rule]);
        expect(publicSsh()?.state).toBe('open');
        answers.probe = () => 'silent';
        await look();
        expect(publicSsh()).toMatchObject({ state: 'unknown', openPorts: [] });
        expect(publicSsh()?.finding).toContain('IPv6: -A INPUT -j ACCEPT');
      });

      it('stays open while one of the ports answers', async () => {
        answers.probe = (_host, port) => (port === 22 ? 'silent' : 'open');
        await look();
        expect(publicSsh()?.state).toBe('open');
      });

      it.each([true, false])(
        'is closed again after a refusal has ended, once a check has logged in (open before: %s)',
        async (wasOpen) => {
          if (!wasOpen) {
            expect(saveClosed('silent')?.state).toBe('closed');
          }
          answers.probe = () => 'refused';
          await look();
          expect(publicSsh()?.state).toBe(wasOpen ? 'open' : 'unknown');
          expect(saveClosed('refused')?.state).toBe(wasOpen ? 'open' : 'unknown');
          answers.probe = () => 'silent';
          await look();
          expect(publicSsh()).toMatchObject({
            state: 'unknown',
            finding: expect.stringMatching(/(?:got no|no longer got a) response/),
          });
          detect([5822]);
          expect(publicSsh()?.state).toBe('unknown');
          expect(saveClosed('silent', null)?.state).toBe('unknown');
          expect(saveClosed('silent', [rule])?.state).toBe('unknown');
          expect(saveClosed('silent')).toMatchObject({ state: 'closed', openPorts: [] });
        },
      );

      it('is not closed when another port of SSH is refused in the same look', () => {
        saveLockdownState(database, machineId, { isLockedDown: true, since, openPorts: [22] });
        const target = { id: machineId, hosting: 'provider' } as const;
        const seen = looked('silent').map((port) =>
          port.port === 5822 ? { ...port, answer: 'refused' as const } : port,
        );
        saveClosedAgain(database, target, evidence(), seen, new Date());
        expect(publicSsh()?.state).toBe('open');
      });

      it('is not called silent any more when a port that was open is refused', async () => {
        answers.probe = () => 'silent';
        await look();
        expect(reasons()).toContain('SSH was open to the internet, and no longer responds');
        answers.probe = () => 'refused';
        await look();
        expect(reasons()).not.toContain('SSH was open to the internet, and no longer responds');
        expect(publicSsh()?.state).toBe('open');
      });

      it('is not silent while a port that was open was not asked', async () => {
        saveLockdownState(database, machineId, { isLockedDown: true, since, openPorts: [22, 2222] });
        expect(saveClosed('silent')).toMatchObject({ state: 'open', openPorts: [22, 2222] });
        const asked: number[] = [];
        answers.probe = (_host, port) => {
          asked.push(port);
          return 'silent';
        };
        await look();
        expect(asked.sort((first, second) => first - second)).toEqual([22, 2222, 5822]);
        expect(publicSsh()?.state).toBe('unknown');
      });

      it('is closed after a check that found nothing on the machine, and silence outside', () => {
        expect(saveClosed('silent')).toMatchObject({ state: 'closed', openPorts: [] });
        expect(reasons()).not.toContain('SSH is open to the internet');
      });

      it.each<[string, PortAnswer, Opening[] | null]>([
        ['a rule still lets it in', 'silent', [rule]],
        ['the machine did not say its rules', 'silent', null],
        ['a port answers', 'open', []],
        ['a port refuses', 'refused', []],
        ['there was no way to ask', 'no_route', []],
      ])('is not closed when %s', (_name, answer, openings) => {
        expect(saveClosed(answer, openings)?.state).toBe('open');
      });
    });

    it('lets a rule for the home network pass only at home', () => {
      const homeRule: Opening = { family: 'ipv4', rule: '-A ufw-user-input -j ACCEPT', source: '192.168.1.0/24' };
      expect(detect([5822], [homeRule])?.state).toBe('unknown');
      changeMachine({ hosting: 'home' });
      const passed = detect([5822], [homeRule]);
      expect(passed?.state).toBe('closed_unseen');
      expect(passed?.finding).toContain(
        'no rule of the firewall, loaded or saved, let in connections from the internet',
      );
      expect(detect([5822], [{ ...homeRule, source: '203.0.113.0/24' }])?.state).toBe('unknown');
    });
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
    const insert = database.insert.bind(database);
    vi.spyOn(database, 'insert').mockImplementation((table) => {
      if (table !== snapshot) return insert(table);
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

  it.each([false, true])(
    'says which port is still open after an undo that was cancelled by hand, closed before: %s',
    async (wasClosed) => {
      if (wasClosed) {
        recordEvent(database, { machineId, type: 'public_ssh_closed', message: 'SSH is closed', actor: 'fleet' });
        saveLockdownState(database, machineId, { isLockedDown: false, since: null });
      }
      set('cancel-undo');
      answers.probe = (host, port) => (host === tailnetAddress || !has('changed') || port === 5822 ? 'open' : 'silent');
      expect(stepOf(await lockDown()).state).toBe('failed');
      expect(publicSsh()).toMatchObject({ state: 'open', openPorts: [5822] });
    },
  );

  it('fails when the machine had undone the change before the confirmation', async () => {
    set('undo-after', '0');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('no longer armed before Fleet confirmed');
    expect(has('mark')).toBe(false);
  });

  it('says that SSH is open when the undo of a closed machine left it so', async () => {
    set('mark', '{"locked_down": true, "confirmed_at": "2026-12-29T08:10:00Z"}');
    saveLockdownState(database, machineId, { isLockedDown: true, since: '2026-12-29T08:10:00Z' });
    set('undo-after', '0');
    set('undo-result', 'open');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('and SSH is open to the internet. The public SSH finding names the rule');
  });

  it('changes nothing when a login before it fails', async () => {
    set('no-sudo');
    const { state, note } = stepOf(await lockDown());
    expect(state).toBe('failed');
    expect(note).toContain('cannot use sudo');
    expect(has('tags')).toBe(false);
    expect(readLockdownState(database, machineId)?.mayHaveChanged).toBe(false);
    expect(readPublicSshHistory(database, machineId)).toBe('unknown');
  });

  it('may have changed something when a login fails after the change', async () => {
    let time = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => (time += 60_000));
    onTestFinished(() => void vi.restoreAllMocks());
    set('break-sudo-with-the-role');
    expect(stepOf(await lockDown()).state).toBe('failed');
    expect(readLockdownState(database, machineId)?.mayHaveChanged).toBe(true);
    expect(readPublicSshHistory(database, machineId)).toBe('closed_before');
  });

  it('waits for the undo of a lockdown that was cut off, and then starts again', async () => {
    set('armed', '3');
    const { state, output } = stepOf(await lockDown());
    expect(state).toBe('succeeded');
    expect(output.indexOf('was never confirmed')).toBeLessThan(output.indexOf('was undone at 2026-12-30T08:15:00Z'));
    expect(output.indexOf('was undone at')).toBeLessThan(output.indexOf('Confirmed'));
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
    [{ isCentral: true }, 'This is the Fleet host'],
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
    ['nas', 'only monitors a TrueNAS system'],
  ])('refuses a machine with the main role %s', (code, problem) => {
    changeMachine({ primaryRoleId: database.select().from(role).where(eq(role.code, code)).get()?.id });
    expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: null }, options())).toEqual({
      ok: false,
      problem: expect.stringContaining(problem),
    });
  });

  it('waits behind a benchmark, but names any other job that is in the way', () => {
    const request = { machineId, mayRestart: false, homeNetwork: null };
    const addJob = (type: JobType, status: 'queued' | 'running') =>
      database.insert(job).values({ type, machineId, status, parameters: {} }).returning().get().id;
    const benchmark = addJob('run_benchmark', 'running');
    changeMachine({ manageLevel: 'manage' });
    const other = startUpdates(database, { machineId, scope: 'all' }, options());
    expect(other).toEqual({ ok: false, problem: 'Another job for this machine is running: Run a benchmark' });
    const queued = startLockdown(database, request, options());
    expect(queued).toMatchObject({ ok: true });
    const types = Object.keys(jobDefinitions);
    expect(claimJob(database, types)).toBeUndefined();
    expect(startLockdown(database, request, options())).toEqual({
      ok: false,
      problem: 'Another job for this machine is waiting: Close public SSH',
    });
    database.update(job).set({ status: 'succeeded' }).where(eq(job.id, benchmark)).run();
    expect(claimJob(database, types)).toMatchObject({ id: queued.ok && queued.jobId });
    database.delete(job).run();
    addJob('install_updates', 'running');
    expect(startLockdown(database, request, options())).toEqual({
      ok: false,
      problem: expect.stringMatching(/^Another job for this machine is running: /),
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
        JSON.stringify(
          auditOf({
            ...sshSections(),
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
          }),
        ),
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
      expect(read('inventory')).toMatch(new RegExp(`"fleet_home_network": "${homeNetwork}"`));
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

    it('is not closed because the machine alone says so', async () => {
      addHomeAddress('192.168.1.77', true);
      await closeAtHome();
      expect(publicSsh()).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('the public IPv4 address belongs to the router') as string,
      });
      expect(publicSsh()?.finding).not.toContain('No check has finished since');
      forgetLockdownState(database, machineId);
      const lockdown = known({ locked_down: true, confirmed_at: '2026-12-30T08:10:00Z' });
      const audit = auditOf({ ...sshSections(), recovery: { lockdown } });
      expect(applyDetection(database, { machineId, audit })).toMatchObject({ ok: true });
      expect(publicSsh()).toMatchObject({
        state: 'closed_unseen',
        finding: expect.stringContaining('No check has finished since') as string,
      });
    });

    it('refuses another network than the one that the owner saw', () => {
      addHomeAddress('192.168.1.77', true);
      for (const seen of [null, '192.168.2.0/24', '0.0.0.0/0']) {
        expect(startLockdown(database, { machineId, mayRestart: false, homeNetwork: seen }, options())).toEqual({
          ok: false,
          problem: expect.stringContaining(`is now ${homeNetwork}`) as string,
        });
      }
    });

    it('changes nothing when the machine has moved to another network since', async () => {
      addHomeAddress('192.168.1.77', true);
      foundOnMachine(['192.168.50.4', 'eth0'], [tailnetAddress, 'tailscale0']);
      const { state, note } = await closeAtHome();
      expect(state).toBe('failed');
      expect(note).toContain('is now 192.168.50.0/24');
      expect(note).toContain('Nothing was changed');
      expect(has('tags')).toBe(false);
      // The machine had said that it is locked down, and that alone is no answer.
      expect(publicSsh()?.state).toBe('unknown');
      const [first] = database.select().from(job).all();
      expect(runJobAgain(database, { jobId: first?.id ?? '', login: null, tryAnyway: false }, options())).toMatchObject(
        { ok: false, problem: expect.stringContaining('is now 192.168.50.0/24') as string },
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
      problem: expect.stringContaining('now unknown') as string,
    });
    await lockDown();
    expect(read('inventory')).toMatch(/"fleet_home_network": ""/);
  });

  it('shows the command for the Fleet host', () => {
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
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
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
    expect(turnOff()).toEqual({ ok: false, problem: expect.stringContaining('only with a temporary key') });
  });

  it('refuses while Fleet has no working login of its own', () => {
    database.update(sshAccess).set({ status: 'unreachable' }).where(eq(sshAccess.username, adminUser)).run();
    expect(turnOff()).toEqual({ ok: false, problem: expect.stringContaining('could be the only way in') });
  });

  it('changes nothing when sudo does not work', async () => {
    set('no-sudo');
    expect((await run()).state).toBe('failed');
    expect(has('script')).toBe(false);
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
  });

  it('leaves the undo armed when its login does not work afterwards', async () => {
    set('result', 'armed');
    set('break-sudo');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('turns ubuntu on again within 5 minutes');
    // Only the script that turns the user off was sent, not the one that stops the undo.
    expect(read('ssh.log').match(/sh -s/g)).toHaveLength(1);
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
  });

  it.each([
    ['just before its time', { passed: 279 }, false],
    ['at its time', { passed: 281 }, true],
    ['at once when the clock jumps ahead', { passed: 20, jump: 7200 }, true],
    ['at its time when the clock jumps back', { passed: 281, jump: -7200 }, true],
    ['at its time after a restart', { passed: 281, isRestarted: true }, true],
    ['not at once after a restart', { passed: 60, isRestarted: true }, false],
    ['in time after a restart with a wrong clock', { passed: 60, jump: -7200, isRestarted: true, up: 281 }, true],
    ['when its time cannot be read', { passed: 20, isDamaged: true }, true],
  ])('asks the clocks and turns the user on again: %s', async (_, change, isTurnedOn) => {
    const {
      passed,
      jump = 0,
      isRestarted = false,
      up = 30,
      isDamaged = false,
    } = change as {
      passed: number;
      jump?: number;
      isRestarted?: boolean;
      up?: number;
      isDamaged?: boolean;
    };
    set('result', 'armed');
    set('break-sudo');
    await run();
    const machineFolder = createTemporaryDirectory();
    const inMachine = (path: string) => join(machineFolder, path);
    const programsFolder = inMachine('bin');
    for (const folder of [programsFolder, inMachine('units'), inMachine('proc/sys/kernel/random')]) {
      mkdirSync(folder, { recursive: true });
    }
    const tell = (time: number, uptime: number, boot: string) => {
      writeFileSync(inMachine('now'), String(time));
      writeFileSync(inMachine('proc/uptime'), `${uptime}.50 0.00\n`);
      writeFileSync(inMachine('proc/sys/kernel/random/boot_id'), `${boot}\n`);
    };
    const stand = {
      date: `cat ${inMachine('now')}`,
      systemctl: `case "$*" in *ActiveState*) echo inactive ;; esac`,
      getent: `case $1 in shadow) echo 'ubuntu:*:1:0:9:7:::' ;; *) echo 'ubuntu:x:1000:1000::/home/ubuntu:/bin/bash' ;; esac`,
      id: `case $2 in ubuntu) echo 1000 ;; *) echo 1001 ;; esac`,
      usermod: `echo "$*" >> ${inMachine('usermod.log')}`,
    };
    for (const [name, content] of Object.entries(stand)) {
      writeFileSync(join(programsFolder, name), `#!/bin/sh\n${content}\n`, { mode: 0o755 });
    }
    const environment = { ...process.env, PATH: `${programsFolder}:${process.env.PATH ?? ''}`, SUDO_USER: adminUser };
    const script = read('script')
      .split('\n')
      .slice(1)
      .join('\n')
      .replaceAll('/etc/systemd/system', inMachine('units'))
      .replaceAll('/var/lib/fleet', inMachine('state'))
      .replaceAll('/proc/', inMachine('proc/'));
    tell(1_000_000, 5000, 'first');
    const answer = execFileSync('sh', ['-s', '--', 'ubuntu'], { input: script, env: environment, encoding: 'utf8' });
    expect(answer).toContain('result=armed');
    expect(readFileSync(inMachine('units/fleet-login-undo-ubuntu.timer'), 'utf8')).toContain('OnUnitInactiveSec=15s');

    const undo = inMachine('state/login-undo/ubuntu');
    if (isDamaged) rmSync(`${undo}.deadline`);
    tell(1_000_000 + passed + jump, isRestarted ? up : 5000 + passed, isRestarted ? 'second' : 'first');
    execFileSync('sh', [undo], { env: environment });
    const changes = readFileSync(inMachine('usermod.log'), 'utf8').trim().split('\n');
    expect(changes.slice(1)).toEqual(
      isTurnedOn ? [expect.stringMatching(/--unlock|--expiredate {2}--shell \/bin\/bash ubuntu/)] : [],
    );
    expect(existsSync(undo)).toBe(!isTurnedOn);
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
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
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
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
  });

  it('names what goes on, and how to turn the user on again as it was', async () => {
    set('result', 'armed');
    set('stopped', 'lingering=yes\nservices=shop.service \nresult=stopped\n');
    const { output } = await run();
    expect(output).toContain('leaves them alone: shop.service');
    expect(output).toContain(`${turnOnCommand('ubuntu')} && sudo loginctl enable-linger ubuntu`);
  });

  it('fails when a program of the user does not stop', async () => {
    set('result', 'armed');
    set('stopped', 'lingering=yes\n');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('some of its programs may still run');
    expect(publicSsh()?.firstLogins).toMatchObject([{ username: 'ubuntu' }]);
  });

  it('ends every program of the user except the services of the machine, and remembers the lingering', async () => {
    set('result', 'armed');
    await run();
    const programsOfUser = ['user@1000.service', 'cron.service', 'session-3.scope', 'shop.service'].map((unit) => {
      const program = spawn('/bin/sleep', ['60'], { stdio: 'ignore' });
      onTestFinished(() => void program.kill());
      return { unit, pid: program.pid ?? 0, program };
    });
    const stand = {
      id: 'echo 1000',
      loginctl: `echo "$*" >> "$here/loginctl.log"; if [ "$1" = disable-linger ]; then rm "$here/lib/systemd/linger/$2"; fi`,
      pgrep: `found=1; for process in ${programsOfUser.map(({ pid }) => pid).join(' ')}; do if kill -0 $process 2> /dev/null; then echo $process; found=0; fi; done; exit $found`,
      ps: `if [ "$2" = stat= ]; then exec /bin/ps -o stat= -p "$4"; fi; case "$* " in ${programsOfUser.map(({ pid, unit }) => `*" ${pid} ") echo ${unit} ;;`).join(' ')} esac`,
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
      expect(programsOfUser.map(({ program }) => program.signalCode)).toEqual(['SIGKILL', 'SIGKILL', 'SIGKILL', null]),
    );
  });

  it('refuses a user that is the admin user under another name', async () => {
    set('result', 'needed');
    const { state, note } = await run();
    expect(state).toBe('failed');
    expect(note).toContain('would lock you out');
  });
});
