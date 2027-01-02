import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { readMachineChecks } from '../../src/server/checks/readChecks';
import { dokployTraefik, officialTraefik } from '../../src/server/checks/judges/exposure';
import { itemOfRule, overriddenGuardId } from '../../src/server/checks/judges/firewall';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  event,
  expectedState,
  firewallState,
  fleetKey,
  job,
  jobStep,
  machine,
  machineAddress,
  role,
  sshAccess,
} from '../../src/server/database/schema';
import { readSavedAudit, saveAudit } from '../../src/server/detection/savedAudit';
import { findOrderProblem, findReloadProblem } from '../../src/server/firewall/findRuleProblem';
import { readFirewallPage } from '../../src/server/firewall/readFirewallPage';
import { findWhoGetsIn, groupRules, markOfRule } from '../../src/server/firewall/rules';
import { writeInsertCommand, writeUfwCommand } from '../../src/server/fixes/centralCommands';
import { applyPreview, readPreview, startFirewallChange, startFix } from '../../src/server/fixes/startFixes';
import { formatMoment } from '../../src/server/formatMoment';
import { runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob, endInterruptedJobs } from '../../src/server/jobs/claimJob';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import {
  addressFamilies,
  changeFirewallSchema,
  parseAudit,
  type AddressFamily,
  type CheckKey,
  type JobType,
  type OwnerRule,
  type UfwRule,
} from '../../src/shared';
import { PlaybookReport } from '../../src/worker/ansible';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { createFullAudit, valueOf, type RecordedAudit } from '../systemAudit';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const tailnetAddress = '100.64.0.9';

/** Stand-ins that behave as one machine. `armed` exists while an undo waits, and `cut` makes each login after the change fail. */
const programs = {
  ssh: `for command; do :; done
printf '%s\\n' "$command" >> "$here/log"
if [ -e "$here/cut" ] && [ -e "$here/changed" ]; then
  if [ -e "$here/armed" ]; then rm "$here/armed" "$here/changed"; echo '"2026-12-30T08:15:00Z"' > "$here/undone"; fi
  echo 'Connection timed out' >&2; exit 255
fi
armed=false; if [ -e "$here/armed" ]; then armed=true; fi
undone=null; if [ -e "$here/undone" ]; then undone=$(cat "$here/undone"); fi
case "$command" in
  *'fleet-remove-access status'*) echo "{\\"armed\\":$armed,\\"seconds_left\\":252,\\"last_undone\\":$undone}" ;;
  *'fleet-rollback status'*)
    if [ "$undone" != null ]; then undone="{\\"finished_at\\":$undone,$(cat "$here/undo-result" 2> /dev/null || echo '"result":"restored"')}"; fi
    echo "{\\"armed\\":$armed,\\"seconds_left\\":252,\\"last_run\\":$undone}" ;;
  *'fleet-rollback arm'*) touch "$here/armed" ;;
  *confirm*) if [ ! -e "$here/armed" ]; then exit 3; fi; rm "$here/armed"; echo '{"confirmed":true,"notes":["All of it is done"]}' ;;
esac`,
  'ansible-playbook': `cat "$2" > "$here/inventory"
case " $* " in
  *' --check '*) printf 'preview %s\\n' "$4" >> "$here/log"; cat "$here/preview"
    if grep -q runner_on_failed "$here/preview"; then exit 2; fi
    echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":0}}}' ;;
  *) printf 'role %s\\n' "$4" >> "$here/log"; touch "$here/changed"; if [ ! -e "$here/arms-nothing" ]; then touch "$here/armed"; fi
    echo '{"_event":"v2_playbook_on_stats","stats":{"atlas":{"ok":1,"changed":1}}}' ;;
esac`,
};
const say = (changes: string[], notes: string[] = []) =>
  `${JSON.stringify({
    _event: 'v2_runner_on_ok',
    task: { name: 'Say what changes' },
    hosts: { atlas: { action: 'ansible.builtin.debug', changed: false, msg: { changes, notes } } },
  })}\n`;

// A test never connects to an address, not even to an example one.
vi.mock(import('../../src/worker/ssh'), async (importOriginal) => ({
  ...(await importOriginal()),
  probePort: () => Promise.resolve('open' as const),
  probeSshBanner: () => Promise.resolve(false),
}));
vi.mock(import('node:net'), async (importOriginal) => ({
  ...(await importOriginal()),
  connect: () => {
    throw new Error('A test must not connect to anything');
  },
}));
// The waits are minutes long.
vi.mock('node:timers/promises', () => ({ setTimeout: () => new Promise((resolve) => setImmediate(resolve)) }));

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machineId: string;
let audit: RecordedAudit;
/** When the machine looked at itself. */
let generatedAt: Date | null = null;
let checkedAt: Date;

const set = (name: string, content = '') => writeFileSync(join(fakes, name), content);
const has = (name: string) => existsSync(join(fakes, name));
const log = () => readFileSync(join(fakes, 'log'), 'utf8').trim().split('\n');
const options = () => ({ actor, settings });

beforeEach(async () => {
  fakes = createTemporaryDirectory();
  for (const [name, script] of Object.entries(programs)) {
    set(name, `#!/bin/sh\nhere=$(dirname "$0")\n${script}\n`);
    chmodSync(join(fakes, name), 0o700);
  }
  vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  onTestFinished(() => void vi.unstubAllEnvs());
  set('preview', say(['Locks the user sam']));

  const directory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_ADMIN_USER: 'alex',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex"]',
  });
  database = await createDatabase();
  mkdirSync(join(directory, 'keys'), { mode: 0o700 });
  await makeMissingFleetKeys(database, settings);
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
  database
    .insert(machineAddress)
    .values({
      machineId,
      address: tailnetAddress,
      family: 'ipv4',
      scope: 'tailnet',
      source: 'detected',
      firstSeenAt: new Date(),
    })
    .run();
  database
    .insert(sshAccess)
    .values({
      machineId,
      host: tailnetAddress,
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      status: 'working',
      hostKey: 'ssh-ed25519 AAAAexample',
    })
    .run();
  audit = createFullAudit();
  generatedAt = null;
  checkedAt = new Date('2026-12-30T12:00:00Z');
  check(true);
});

/** What a check of the machine finds now, with the first one as what is right. */
function check(isSetUp = false) {
  checkedAt = new Date(checkedAt.getTime() + 6 * 60 * 60 * 1000);
  const parsed = parseAudit(audit);
  const target = database.select().from(machine).get();
  if (!parsed || !target) throw new Error('The sample has a wrong form');
  parsed.generated_at = (generatedAt ?? new Date()).toISOString();
  const outside = { answers: [], problems: [], notChecked: [] };
  database.transaction((transaction) => {
    saveAudit(transaction, machineId, parsed, checkedAt);
    const subject = readSubject(transaction, settings, { machine: target, audit: parsed, outside, now: checkedAt });
    saveResults(transaction, subject, { isSetUp });
  });
}
const add = (name: string, ...entries: object[]) => valueOf<object[]>(audit, name).push(...entries);
function findMark(key: CheckKey, text = '') {
  const found = readMachineChecks(database, machineId, checkedAt).checks.find((entry) => entry.key === key);
  const difference = found?.differences.find(({ actual, expected }) => `${actual} ${expected}`.includes(text));
  if (!difference) throw new Error(`Nothing is open in ${key}: ${JSON.stringify(found?.differences)}`);
  return difference.mark;
}
const fix = (key: CheckKey, text = '') =>
  startFix(database, { machineId, checkKey: key, mark: findMark(key, text) }, options());
const lastChange = () => {
  const { parameters } = database.select().from(job).all().at(-1) ?? {};
  return (parameters as { change?: unknown }).change;
};
const addUser = (name = 'sam') =>
  add('accounts.login_users', {
    name,
    user_id: 1001,
    group_id: 1001,
    home: `/home/${name}`,
    shell: '/bin/bash',
    password: 'set',
  });

async function runNext() {
  const next = claimJob(database, Object.keys(jobDefinitions));
  if (!next) throw new Error('There is no job');
  await runJob(next, { database, settings, definitions: jobDefinitions, stopping: new AbortController().signal });
  const step = database.select().from(jobStep).where(eq(jobStep.jobId, next.id)).get();
  return { id: next.id, status: step?.status, error: step?.error ?? '', output: step?.output ?? '' };
}
async function preview(result: ReturnType<typeof startFix>) {
  if (!result.ok || result.start.kind !== 'preview') throw new Error(JSON.stringify(result));
  await runNext();
  return result.start.jobId;
}
async function previewUser() {
  addUser();
  check();
  return preview(fix('accounts_logins', 'sam'));
}

describe('what puts a finding right', () => {
  it('knows the change for each of the five changes of the spec', () => {
    addUser('x$(id)');
    add('ssh.listening', {
      protocol: 'tcp',
      address: '0.0.0.0',
      interface: null,
      port: 2222,
      scope: 'any',
      processes: [{ program: 'sshd', executable: '/usr/sbin/sshd', user: 'root', unit: 'other.service' }],
    });
    valueOf<{ containers: object[] }>(audit, 'exposure.container_ports').containers.push({
      protocol: 'tcp',
      address: '0.0.0.0',
      port: 8088,
      container: 'web',
      container_port: 80,
      image: 'example/web:1',
      scope: 'any',
    });
    const [, file] = valueOf<{ path: string; keys: object[] }[]>(audit, 'ssh.authorized_keys');
    file?.keys.push({ type: 'ssh-ed25519', fingerprint: `SHA256:${'C'.repeat(43)}`, comment: '$(id)', options: [] });
    const loaded = valueOf<Record<string, { active: boolean }>>(audit, 'firewall.ufw_loaded');
    for (const family of Object.values(loaded)) family.active = false;
    check();
    const cases: [CheckKey, string, object][] = [
      ['accounts_logins', 'x$(id)', { type: 'remove_access', access: { kind: 'user', name: 'x$(id)' } }],
      ['firewall_on', '', { type: 'role', tag: 'firewall' }],
      [
        'ssh_listening',
        '2222',
        { type: 'remove_access', access: { kind: 'ssh_server', port: 2222, units: ['other.service'] } },
      ],
      [
        'exposure_containers',
        'web',
        { type: 'remove_access', access: { kind: 'container', name: 'web', protocol: 'tcp', port: 8088 } },
      ],
      [
        'ssh_keys',
        '',
        {
          type: 'remove_access',
          access: { kind: 'key', user: 'alex', path: file?.path, fingerprints: [`SHA256:${'C'.repeat(43)}`] },
        },
      ],
    ];
    for (const [key, text, change] of cases) {
      database.delete(job).run();
      expect(fix(key, text), key).toMatchObject({ ok: true, start: { kind: 'preview' } });
      expect(lastChange(), key).toEqual(change);
    }
  });

  const addProxy = (image: string) => {
    const published = valueOf<{ containers: object[] }>(audit, 'exposure.container_ports');
    const entry = { protocol: 'tcp', port: 80, container_port: 80, address: '0.0.0.0', scope: 'any' };
    published.containers.push({ ...entry, container: 'dokploy-traefik', image });
    check();
  };

  it('can stop a container that only has the name of the one with Traefik', async () => {
    addProxy('nginx:1');
    set('preview', say(['Stops the container dokploy-traefik, image nginx:1']));
    const id = await preview(fix('exposure_containers', 'known to be Traefik'));
    expect(lastChange()).toMatchObject({ access: { kind: 'container', name: 'dokploy-traefik', port: 80 } });
    expect(applyPreview(database, id, options())).toMatchObject({ ok: true });
    expect(await runNext()).toMatchObject({ status: 'succeeded' });
  });

  it('knows the proxy of Dokploy on the machine by the same image as the check', () => {
    const program = readFileSync('bootstrap/roles/remove_access/files/fleet-remove-access', 'utf8');
    const pattern = /^OFFICIAL_TRAEFIK = re\.compile\(r"(.*)"\)$/m.exec(program)?.[1];
    expect(pattern).toBe(officialTraefik.source.replace('^', '').replaceAll('\\/', '/'));
    expect(program).toContain(`PROXY = "${dokployTraefik}"`);
  });

  it.each([
    ['nginx:1', 'known to be Traefik', 4],
    [`sha256:${'1'.repeat(64)}`, 'known to be Traefik', 4],
    ['traefik:v3.8.3', 'dokploy-traefik', 0],
  ])('gives the owner of the Fleet host commands for such a container with the image %s', (image, text, count) => {
    database.update(machine).set({ isCentral: true }).run();
    addProxy(image);
    const result = fix('exposure_containers', text);
    if (!result.ok || result.start.kind !== 'by_hand') throw new Error(JSON.stringify(result));
    const { reason, commands } = result.start;
    expect(commands).toHaveLength(count);
    expect(reason.includes('Dokploy manages this container')).toBe(count === 0);
    if (count > 0) expect(commands).toContain('sudo docker stop dokploy-traefik');
  });

  it('says that Swarm would start its containers again', () => {
    const published = valueOf<{ containers: object[]; services: object[] }>(audit, 'exposure.container_ports');
    const port = { protocol: 'tcp', port: 8090, container_port: 80 };
    published.containers.push({ ...port, container: 'site', image: 'example/web:1', address: '0.0.0.0', scope: 'any' });
    published.services.push({ ...port, service: 'site', mode: 'host' });
    check();
    for (const text of ['container site', 'service site']) {
      expect(fix('exposure_containers', text)).toMatchObject({
        start: { kind: 'by_hand', commands: ['sudo docker service update --publish-rm 80 site'] },
      });
    }
  });

  it('stops the container behind an SSH greeting, and never the program in front', () => {
    const answers = (port: number, program: string, unit: string) =>
      add('ssh.listening', {
        protocol: 'tcp',
        address: '0.0.0.0',
        interface: null,
        port,
        scope: 'any',
        processes: [{ program, executable: `/usr/bin/${program}`, user: 'root', unit }],
      });
    answers(2222, 'docker-proxy', 'docker.service');
    answers(2223, 'nginx', 'nginx.service');
    valueOf<{ containers: object[] }>(audit, 'exposure.container_ports').containers.push({
      protocol: 'tcp',
      address: '0.0.0.0',
      port: 2222,
      container: 'git',
      container_port: 22,
      image: 'example/git:1',
      scope: 'any',
    });
    check();
    expect(fix('ssh_listening', '2223')).toMatchObject({
      start: { kind: 'by_hand', reason: expect.stringContaining('nginx') },
    });
    expect(fix('ssh_listening', '2222')).toMatchObject({ start: { kind: 'preview' } });
    expect(lastChange()).toMatchObject({ access: { kind: 'container', name: 'git', port: 2222 } });
  });

  it('takes only the keys of Fleet away from the user of the first login', () => {
    const fingerprint = database.select().from(fleetKey).all()[0]?.fingerprint ?? '';
    const [root] = valueOf<{ keys: { fingerprint: string }[] }[]>(audit, 'ssh.authorized_keys');
    if (root?.keys[0]) root.keys.push({ ...root.keys[0], fingerprint });
    check();
    expect(fix('ssh_setup_key')).toMatchObject({ ok: true, start: { kind: 'preview' } });
    expect(lastChange()).toMatchObject({ access: { kind: 'key', user: 'root', fingerprints: [fingerprint] } });
  });

  it('locks neither the admin user, nor takes out the key that Fleet or the owner logs in with', () => {
    database.delete(expectedState).where(eq(expectedState.checkKey, 'accounts_logins')).run();
    const fingerprint = database.select().from(fleetKey).all()[0]?.fingerprint ?? '';
    const file = valueOf<{ user: string; path: string; keys: object[] }[]>(audit, 'ssh.authorized_keys').find(
      ({ user }) => user === 'alex',
    );
    file?.keys.push({ type: 'ssh-ed25519', fingerprint, comment: 'fleet', options: ['from="192.0.2.4"'] });
    check();
    expect(fix('ssh_keys', '192.0.2.4')).toMatchObject({
      ok: true,
      start: { kind: 'by_hand', commands: [`sudo nano ${file?.path}`] },
    });
    database
      .insert(expectedState)
      .values({ machineId, checkKey: 'accounts_logins', expected: { items: [] }, setBy: 'owner' })
      .run();
    check();
    expect(fix('accounts_logins', 'alex')).toMatchObject({ ok: true, start: { kind: 'by_hand' } });
    expect(database.select().from(job).all()).toEqual([]);
  });

  it.each([
    ['ssh_listening', '22'],
    ['recovery_restore_ssh', ''],
  ] as [CheckKey, string][])('says that %s needs a lockdown on a machine that is not closed', (key, text) => {
    // Somebody opened it again, so the way back in has to be there.
    Object.assign(valueOf<object>(audit, 'recovery.lockdown'), {
      locked_down: false,
      restore_goes_back_to: '2026-12-01T00:00:00Z',
    });
    check();
    if (key === 'ssh_listening') {
      add('ssh.listening', {
        protocol: 'tcp',
        address: '0.0.0.0',
        interface: null,
        port: 22,
        scope: 'any',
        processes: [],
      });
      check();
    }
    expect(fix(key, text)).toMatchObject({
      start: { kind: 'by_hand', reason: expect.stringContaining('Press "Close public SSH"'), commands: [] },
    });
    const mark = findMark(key, text);
    database.update(machine).set({ isCentral: true }).run();
    expect(startFix(database, { machineId, checkKey: key, mark }, options())).toMatchObject({
      start: { kind: 'by_hand', commands: ['./bootstrap/install.sh --lockdown atlas'] },
    });
  });

  it('gives commands instead for the central machine, and refuses a finding that is gone', () => {
    addUser();
    check();
    const mark = findMark('accounts_logins', 'sam');
    database.update(machine).set({ isCentral: true }).run();
    expect(startFix(database, { machineId, checkKey: 'accounts_logins', mark }, options())).toMatchObject({
      ok: true,
      start: { kind: 'by_hand', commands: [expect.stringContaining('sam')] },
    });
    expect(
      startFix(database, { machineId, checkKey: 'accounts_logins', mark: 'f'.repeat(16) }, options()),
    ).toMatchObject({ ok: false });
    expect(database.select().from(job).all()).toEqual([]);
  });

  it('says that a machine behind a home gateway needs a login over Tailscale', () => {
    addUser();
    check();
    database.update(sshAccess).set({ host: '192.168.50.9', port: 22 }).run();
    database.update(machine).set({ hosting: 'home' }).run();
    expect(fix('accounts_logins', 'sam')).toMatchObject({
      ok: true,
      start: { kind: 'by_hand', reason: expect.stringContaining('Tailscale') },
    });
  });
});

describe('making the change that the owner saw', () => {
  it('proves the login, looks again, changes, proves another login, and only then confirms', async () => {
    const id = await previewUser();
    expect(readPreview(database, id)).toMatchObject({ state: 'ready', changes: ['Locks the user sam'] });
    // Looking is no event, and changes nothing.
    expect(database.select().from(event).where(eq(event.type, 'job_started')).all()).toEqual([]);
    expect(log()).toEqual(['preview remove_access']);
    expect(applyPreview(database, id, options())).toMatchObject({ ok: true });
    const { status, output } = await runNext();
    expect(status).toBe('succeeded');
    expect(output).toContain('Confirmed');
    expect(output).toContain('All of it is done');
    const commands = log().slice(1);
    const changedAt = commands.indexOf('role remove_access');
    const isProof = (command: string) => command === 'sudo -n true';
    expect(commands.slice(0, changedAt).filter(isProof)).toHaveLength(2);
    expect(commands.slice(0, changedAt)).toContain('preview remove_access');
    const confirmedAt = commands.findIndex((command) => command.includes('confirm'));
    expect(commands.slice(changedAt, confirmedAt).filter(isProof)).toHaveLength(1);
    expect(readFileSync(join(fakes, 'inventory'), 'utf8')).toContain('"remove_access_leave_undo_armed": true');
  });

  it('confirms nothing when the login fails, and says that the machine went back', async () => {
    const id = await previewUser();
    applyPreview(database, id, options());
    set('cut');
    const { status, error } = await runNext();
    expect(status).toBe('failed');
    expect(error).toContain('The settings from before the change are back');
    expect(log().some((command) => command.includes('confirm'))).toBe(false);
    expect(has('changed')).toBe(false);
  });

  it('stops when the machine would do something else by now', async () => {
    const id = await previewUser();
    applyPreview(database, id, options());
    set('preview', say(['Locks the user sam', 'Takes sam out of the groups sudo']));
    expect(await runNext()).toMatchObject({ status: 'failed', error: expect.stringContaining('has changed since') });
    expect(has('changed')).toBe(false);
  });

  it('changes nothing that nobody armed an undo for', async () => {
    const id = await previewUser();
    applyPreview(database, id, options());
    set('arms-nothing');
    expect(await runNext()).toMatchObject({ status: 'failed', error: expect.stringContaining('no longer armed') });
    expect(log().some((command) => command.includes('confirm'))).toBe(false);
  });

  it('shows no preview of a program that broke', async () => {
    set(
      'preview',
      `${JSON.stringify({
        _event: 'v2_runner_on_failed',
        task: { name: 'Compare' },
        hosts: { atlas: { failed: true, action: 'ansible.builtin.script', msg: 'non-zero return code' } },
      })}\n`,
    );
    expect(readPreview(database, await previewUser())).toMatchObject({ state: 'failed' });
  });

  it('starts nothing without a change, and nothing for a finding that is gone', async () => {
    set('preview', say([], ['There is no user sam any more']));
    expect(applyPreview(database, await previewUser(), options())).toMatchObject({ ok: false });
    set('preview', say(['Locks the user sam']));
    const id = await preview(fix('accounts_logins', 'sam'));
    valueOf<object[]>(audit, 'accounts.login_users').pop();
    check();
    expect(applyPreview(database, id, options())).toMatchObject({ ok: false });
  });

  it('says after a stop of the worker that the machine decides by itself', async () => {
    const id = await previewUser();
    applyPreview(database, id, options());
    const next = claimJob(database, Object.keys(jobDefinitions));
    expect(next?.type).toBe('fix_check');
    database
      .update(jobStep)
      .set({ status: 'running' })
      .where(eq(jobStep.jobId, next?.id ?? ''))
      .run();
    endInterruptedJobs(database, (transaction, ended) =>
      jobDefinitions[ended.type as JobType].end?.(transaction, ended),
    );
    const step = database
      .select()
      .from(jobStep)
      .where(eq(jobStep.jobId, next?.id ?? ''))
      .get();
    expect(step?.output).toContain('the machine undoes it by itself');
  });
});

describe('what Fleet does not fix', () => {
  const notFixable = { ok: false, problem: expect.stringContaining('Fleet cannot fix this finding') };
  const jobs = () => database.select().from(job).all();
  /** An open finding of a check that the sample has no answer for. */
  const open = (checkKey: CheckKey, id: string) => {
    const firstSeenAt = new Date();
    const difference = { id, actual: 'Found', expected: null, severity: 'warning', meaning: 'Example' } as const;
    database
      .insert(checkResult)
      .values({
        machineId,
        checkKey,
        status: 'changed',
        severity: 'warning',
        actual: { items: [], problem: null, notChecked: null, isReviewed: true },
        differences: [{ ...difference, firstSeenAt: firstSeenAt.toISOString() }],
        firstSeenAt,
        checkedAt: firstSeenAt,
      })
      .run();
  };
  const overrideGuard = () => open('firewall_package_guard', overriddenGuardId);
  const findingOf = (key: CheckKey, text = '') => ({ checkKey: key, mark: findMark(key, text) });
  const isOffered = (key: CheckKey) =>
    readMachineChecks(database, machineId, checkedAt)
      .checks.find((entry) => entry.key === key)
      ?.differences.map(({ canFix }) => canFix);
  /** A job that got a finding before Fleet refused it. */
  const giveFinding = (jobId: string, finding: ReturnType<typeof findingOf>) => {
    const { parameters } = jobs().find(({ id }) => id === jobId) ?? {};
    database
      .update(job)
      .set({ parameters: { ...(parameters as object), finding } })
      .where(eq(job.id, jobId))
      .run();
  };
  const runAgain = (jobId: string) =>
    runJobAgain(database, { jobId, login: null, tryAnyway: false }, { actor, settings });

  it('starts nothing for the protection that somebody has overridden', () => {
    overrideGuard();
    expect(isOffered('firewall_package_guard')).toEqual([false]);
    expect(fix('firewall_package_guard')).toEqual(notFixable);
    expect(jobs()).toEqual([]);
  });

  it('starts nothing for a check without a fix', () => {
    open('tailscale_tag', 'tag');
    expect(isOffered('tailscale_tag')).toEqual([false]);
    expect(fix('tailscale_tag')).toEqual(notFixable);
    expect(jobs()).toEqual([]);
  });

  it.each([{ manageLevel: 'record' }, { lifecycle: 'retired' }, { kind: 'network_device' }] as const)(
    'starts nothing on a machine that Fleet does not check: %o',
    (values) => {
      addUser();
      check();
      const mark = findMark('accounts_logins', 'sam');
      database.update(machine).set(values).run();
      expect(startFix(database, { machineId, checkKey: 'accounts_logins', mark }, options())).toEqual(notFixable);
      expect(jobs()).toEqual([]);
    },
  );

  it('does not let a preview of it be confirmed, or run again', async () => {
    const id = await previewUser();
    overrideGuard();
    giveFinding(id, findingOf('firewall_package_guard'));
    const before = jobs();
    expect(applyPreview(database, id, options())).toEqual(notFixable);
    expect(runAgain(id)).toEqual(notFixable);
    expect(jobs()).toEqual(before);
  });

  it('runs a failed fix again to finish it, but not once Fleet cannot fix it', async () => {
    applyPreview(database, await previewUser(), options());
    set('arms-nothing');
    const { id, status } = await runNext();
    expect(status).toBe('failed');
    const finding = findingOf('accounts_logins', 'sam');
    overrideGuard();
    giveFinding(id, findingOf('firewall_package_guard'));
    const before = jobs();
    expect(runAgain(id)).toEqual(notFixable);
    expect(jobs()).toEqual(before);
    giveFinding(id, finding);
    expect(runAgain(id)).toEqual({ ok: true, jobId: id });
    database.update(job).set({ status: 'failed' }).where(eq(job.id, id)).run();
    valueOf<object[]>(audit, 'accounts.login_users').pop();
    check();
    // The change can be on the machine with the undo still armed, so the owner has to be able to finish.
    expect(runAgain(id)).toEqual({ ok: true, jobId: id });
    database.update(job).set({ status: 'failed' }).where(eq(job.id, id)).run();
    database.update(machine).set({ manageLevel: 'record' }).run();
    expect(runAgain(id)).toEqual(notFixable);
    database.update(machine).set({ manageLevel: 'manage' }).run();
    database.update(job).set({ status: 'succeeded' }).where(eq(job.id, id)).run();
    const ended = jobs();
    expect(runAgain(id)).toMatchObject({ ok: false, problem: expect.stringContaining('no longer open') });
    expect(jobs()).toEqual(ended);
  });

  const neverChanged: [string, string, () => void][] = [
    ['the Fleet host', 'This is the Fleet host', () => database.update(machine).set({ isCentral: true }).run()],
    [
      'a Proxmox node',
      'Proxmox node',
      () => {
        const nodeRole = database.select().from(role).where(eq(role.code, 'pve')).get();
        database.update(machine).set({ primaryRoleId: nodeRole?.id }).run();
      },
    ],
    [
      'a machine behind a home gateway',
      'only through the home gateway',
      () => {
        database.update(sshAccess).set({ host: '192.168.50.9', port: 22 }).run();
        database.update(machine).set({ hosting: 'home' }).where(eq(machine.id, machineId)).run();
      },
    ],
  ];
  it.each(neverChanged)('changes nothing on %s, whichever function is called', async (_, problem, become) => {
    const id = await previewUser();
    applyPreview(database, id, options());
    set('arms-nothing');
    const failed = await runNext();
    const before = jobs();
    become();
    const refused = { ok: false, problem: expect.stringContaining(problem) };
    expect(fix('accounts_logins', 'sam')).toMatchObject({ ok: true, start: { kind: 'by_hand' } });
    const added = { action: 'allow', protocol: 'tcp', port: '8080', source: null } as const;
    const change = startFirewallChange(database, { machineId, add: added, remove: null }, options());
    expect(change.ok && change.start.kind === 'preview').toBe(false);
    expect(applyPreview(database, id, options())).toEqual(refused);
    expect(runAgain(id)).toEqual(refused);
    expect(runAgain(failed.id)).toEqual(refused);
    expect(jobs()).toEqual(before);
  });
});

describe('the tab Firewall', () => {
  const rule: OwnerRule = { action: 'allow', protocol: 'tcp', port: '8080', source: null };
  const ruleOnMachine = (values: Partial<UfwRule> = {}): UfwRule => ({
    family: 'ipv4',
    action: 'allow',
    direction: 'in',
    protocol: 'tcp',
    to_address: '0.0.0.0/0',
    to_port: '8080',
    to_application: null,
    from_address: '0.0.0.0/0',
    from_port: 'any',
    from_application: null,
    interface_in: null,
    interface_out: null,
    log: null,
    comment: 'fleet owner',
    ...values,
  });
  const saveRules = (...rules: object[]) => {
    const values = { active: true, defaultIn: 'deny', rules: rules as never, checkedAt: new Date() };
    database
      .insert(firewallState)
      .values({ machineId, type: 'ufw', ...values })
      .onConflictDoUpdate({ target: firewallState.machineId, set: values })
      .run();
  };
  /** What UFW loads of these rules. */
  const setLoaded = (rules: UfwRule[]) => {
    const loaded = valueOf<Record<AddressFamily, { rules: string[] }>>(audit, 'firewall.ufw_loaded');
    for (const family of addressFamilies) {
      const chain = family === 'ipv4' ? 'ufw-user-input' : 'ufw6-user-input';
      const lines = rules
        .filter((one) => one.family === family)
        .map((one) =>
          [
            `-A ${chain}`,
            ...(['0.0.0.0/0', '::/0'].includes(one.from_address) ? [] : [`-s ${one.from_address}`]),
            ...(one.interface_in ? [`-i ${one.interface_in}`] : []),
            ...(one.to_port === 'any'
              ? one.protocol === 'any'
                ? []
                : [`-p ${one.protocol}`]
              : [
                  `-p ${one.protocol} -m ${/[:,]/.test(one.to_port) ? 'multiport --dports' : `${one.protocol} --dport`} ${one.to_port}`,
                ]),
            `-j ${one.action === 'allow' ? 'ACCEPT' : 'DROP'}`,
          ].join(' '),
        );
      loaded[family].rules = [...loaded[family].rules.filter((text) => !text.startsWith(`-A ${chain} `)), ...lines];
    }
  };
  /** What `fleet-audit` says can let SSH in, behind which rule ever. */
  const setOpenings = (...rules: string[]) => {
    const openings = valueOf<object[]>(audit, 'firewall.ssh_openings');
    openings.splice(
      0,
      openings.length,
      ...rules.map((text) => ({ family: 'ipv4', rule: text, source: null, ports: [22] })),
    );
  };
  const withoutSsh = (rules: UfwRule[]) => rules.filter(({ to_port }) => !['22', '5822'].includes(to_port));
  const page = () => {
    const found = readFirewallPage(database, machineId, settings);
    if (!found) throw new Error('No page');
    return found;
  };

  it('shows the two rules of UFW for one port as one, with who made it', () => {
    saveRules(
      ruleOnMachine(),
      ruleOnMachine({ family: 'ipv6', to_address: '::/0', from_address: '::/0' }),
      ruleOnMachine({ to_port: '443', comment: 'fleet' }),
      ruleOnMachine({ to_port: '3306', from_address: '192.0.2.77', comment: '\u001b[2J$(id)' }),
    );
    const { rules, problem } = page();
    expect(problem).toBeNull();
    expect(rules).toHaveLength(3);
    expect(rules[0]).toMatchObject({ madeBy: 'owner', isUnused: true, problem: null, form: rule });
    expect(rules[0]?.text).toBe('Allows TCP port 8080 from everywhere');
    expect(rules[1]).toMatchObject({ madeBy: 'fleet', problem: expect.stringContaining('setup'), form: null });
    expect(rules[2]).toMatchObject({ madeBy: 'other', form: null });
    expect(rules[2]?.comment).not.toContain('\u001b');
  });

  it('edits a rule by taking the old one and adding the new one, and then expects the old one no more', async () => {
    saveRules(ruleOnMachine());
    valueOf<{ rules: object[] }>(audit, 'firewall.ufw_rules').rules.push(ruleOnMachine());
    check(true);
    const expectsIt = () =>
      JSON.stringify(
        database.select().from(expectedState).where(eq(expectedState.checkKey, 'firewall_rules')).get(),
      ).includes('8080');
    expect(expectsIt()).toBe(true);
    set('preview', say(['Removes a rule', 'Adds a rule']));
    const mark = page().rules[0]?.mark ?? '';
    const newRule = { ...rule, port: '8081' };
    expect(startFirewallChange(database, { machineId, add: newRule, remove: mark }, options())).toMatchObject({
      ok: true,
    });
    expect(lastChange()).toMatchObject({ add: [newRule], remove: [ruleOnMachine()] });
    const { id } = await runNext();
    applyPreview(database, id, options());
    expect(await runNext()).toMatchObject({ status: 'succeeded' });
    expect(log()).toContain('role firewall_rules');
    expect(log().some((command) => command.includes('confirm firewall_rules'))).toBe(true);
    expect(expectsIt()).toBe(false);
  });

  it.each([
    { isCentral: false, isKnown: true },
    { isCentral: true, isKnown: true },
    { isCentral: true, isKnown: false },
  ])('does not take away the rule that keeps SSH closed (%o)', ({ isCentral, isKnown }) => {
    const shield = { action: 'deny', to_port: '5822', comment: '' } as const;
    const range = { to_port: '5000:6000', comment: '' };
    if (isKnown) valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
    else
      Object.assign(audit.sections.recovery?.lockdown ?? {}, {
        status: 'unknown',
        value: undefined,
        reason: 'no answer',
      });
    const answer = valueOf<{ rules: UfwRule[] }>(audit, 'firewall.ufw_rules');
    answer.rules = [ruleOnMachine(shield), ...withoutSsh(answer.rules), ruleOnMachine(range)];
    check();
    saveRules(ruleOnMachine(shield), ruleOnMachine(range));
    database.update(machine).set({ isCentral }).run();
    const remove = page().rules[0]?.mark ?? '';
    expect(startFirewallChange(database, { machineId, add: null, remove }, options())).toMatchObject({
      ok: false,
      problem: expect.stringContaining('port 5822'),
    });
    expect(fix('firewall_rules', 'deny in tcp')).toMatchObject({
      start: { kind: 'by_hand', reason: expect.stringContaining('5000:6000') },
    });
    expect(database.select().from(job).all()).toEqual([]);
  });

  it('gives no command to load the files of UFW again when they would open SSH', () => {
    valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
    const line = '-A ufw-before-input -p tcp -m tcp --dport 9999 -j ACCEPT';
    valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.push(line);
    check();
    const { rules } = valueOf<{ rules: UfwRule[] }>(audit, 'firewall.ufw_rules');
    const closed = withoutSsh(rules);
    saveRules(...closed);
    expect(fix('firewall_rules', '9999')).toMatchObject({
      start: { commands: ['sudo ufw show raw', 'sudo ufw reload'] },
    });
    saveRules(...closed, ruleOnMachine({ to_port: '5000:6000', comment: '' }));
    expect(fix('firewall_rules', '9999')).toMatchObject({
      start: { commands: [], reason: expect.stringContaining('5000:6000') },
    });
    saveRules(...closed.filter(({ interface_in }) => interface_in === null));
    expect(fix('firewall_rules', '9999')).toMatchObject({
      start: { commands: [], reason: expect.stringContaining('closed to your tailnet') },
    });
  });

  it('says how to put the order of the rules right, and not when that would open SSH', () => {
    valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
    setOpenings();
    const answer = valueOf<{ rules: UfwRule[] }>(audit, 'firewall.ufw_rules');
    const closed = withoutSsh(answer.rules);
    const [refusal, wide] = [
      ruleOnMachine({ action: 'deny', to_port: '5822', comment: '' }),
      ruleOnMachine({ to_port: '5000:6000', comment: '' }),
    ];
    const setOrder = (...rules: UfwRule[]) => {
      answer.rules = [...closed, ...rules];
      setLoaded(answer.rules);
      check();
      saveRules(...answer.rules);
    };
    const expectOrder = (...rules: UfwRule[]) => {
      database.delete(expectedState).where(eq(expectedState.checkKey, 'firewall_rules')).run();
      const items = [...closed, ...rules].map(itemOfRule);
      database
        .insert(expectedState)
        .values({ machineId, checkKey: 'firewall_rules', expected: { items }, setBy: 'owner' })
        .run();
    };
    expectOrder(refusal, wide);
    setOrder(wide, refusal);
    expect(fix('firewall_rules', 'Order of the rules')).toMatchObject({
      start: {
        reason: expect.stringContaining('delete the rule that "Drops TCP port 5822 from everywhere, only over IPv4"'),
        commands: [
          'sudo ufw status numbered',
          'sudo ufw delete <number>',
          'sudo ufw insert <number> deny proto tcp from 0.0.0.0/0 to 0.0.0.0/0 port 5822',
        ],
      },
    });
    expectOrder(wide, refusal);
    setOrder(refusal, wide);
    expect(fix('firewall_rules', 'Order of the rules')).toMatchObject({
      start: { reason: expect.stringContaining('would be open to the internet again'), commands: [] },
    });
  });

  it('refuses a rule that is gone, a machine that Fleet only watches, and text that is no rule', () => {
    saveRules();
    expect(startFirewallChange(database, { machineId, add: null, remove: 'f'.repeat(16) }, options()).ok).toBe(false);
    database.update(machine).set({ manageLevel: 'monitor' }).run();
    expect(startFirewallChange(database, { machineId, add: rule, remove: null }, options()).ok).toBe(false);
    for (const wrong of [
      { port: '80; reboot' },
      { port: '0' },
      { port: '90:80' },
      { port: '80:90', protocol: 'any' },
      { source: '$(id)' },
      { port: null },
    ]) {
      const parsed = changeFirewallSchema.safeParse({ machineId, add: { ...rule, ...wrong }, remove: null });
      expect(parsed.success, JSON.stringify(wrong)).toBe(false);
    }
  });

  it('says who gets in through a rule for an application, and over each address family', () => {
    const use = { protocol: 'tcp', port: 443 };
    const application = { to_port: '80,443', to_application: 'Nginx Full' };
    expect(findWhoGetsIn([ruleOnMachine(application)], use, 'deny').isForEverybody).toBe(true);
    const refused = ruleOnMachine({ action: 'deny', to_port: '443' });
    const open6 = ruleOnMachine({ family: 'ipv6', to_port: '443', to_address: '::/0', from_address: '::/0' });
    expect(findWhoGetsIn([refused, open6], use, 'deny').isForEverybody).toBe(true);
    expect(findWhoGetsIn([refused], use, 'deny').isForEverybody).toBe(false);
  });

  it('shows all rules of an application as one', () => {
    const samba = { to_application: 'Samba', comment: '' };
    const parts = [
      ruleOnMachine({ ...samba, protocol: 'udp', to_port: '137,138' }),
      ruleOnMachine({ ...samba, to_port: '139,445' }),
    ];
    expect(groupRules(parts)).toHaveLength(1);
  });

  it('says what the undo says about SSH', async () => {
    valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
    check();
    const isBack = 'The settings from before the change are back';
    const answers = [
      ['"result":"open","ssh":"open to the internet"', 'The undo ran, and SSH is open to the internet'],
      ['"result":"restored","ssh":"not known"', 'could not determine whether SSH is closed now'],
      ['"result":"restored","ssh":"as before"', isBack],
    ] as const;
    for (const [answer, expected] of answers) {
      for (const name of ['cut', 'changed', 'undone', 'armed']) rmSync(join(fakes, name), { force: true });
      set('preview', say(['Adds a rule']));
      set('undo-result', answer);
      const id = await preview(startFirewallChange(database, { machineId, add: rule, remove: null }, options()));
      applyPreview(database, id, options());
      set('cut');
      const { error } = await runNext();
      expect(error).toContain(expected);
      expect(error.includes(isBack)).toBe(expected === isBack);
    }
  });

  it('shows no command for the central machine that would lock the owner out or open SSH', () => {
    database.update(machine).set({ isCentral: true }).run();
    const start = (values: Partial<OwnerRule>) =>
      startFirewallChange(database, { machineId, add: { ...rule, ...values }, remove: null }, options());
    expect(start({})).toMatchObject({ ok: true, start: { kind: 'by_hand', commands: [writeUfwCommand(rule)] } });
    for (const refused of [
      { action: 'deny', port: '5822' },
      { action: 'deny', source: '100.0.0.0/8' },
      { action: 'deny', source: '100.64.0.9' },
      { action: 'deny', source: 'fd7a:115c:a1e0::9' },
      { port: '22' },
      { port: '20:30' },
      { protocol: 'any', port: null, source: '203.0.113.7' },
      { port: '22', source: '192.168.1.0/24' },
    ] as const) {
      expect(start(refused).ok, JSON.stringify(refused)).toBe(false);
    }
    expect(start({ action: 'deny', source: '203.0.113.7' }).ok).toBe(true);
    expect(start({ port: '22', source: '100.64.0.0/10' }).ok).toBe(true);
    expect(database.select().from(job).all()).toEqual([]);
  });

  describe('for the central machine that is closed', () => {
    const line = '-A ufw-before-input -p tcp -m tcp --dport 9999 -j ACCEPT';
    let fromSetup: UfwRule[] = [];
    const setRules = (...rules: UfwRule[]) => {
      const answer = valueOf<{ rules: UfwRule[] }>(audit, 'firewall.ufw_rules');
      answer.rules = [...fromSetup, ...rules];
      setLoaded(answer.rules);
    };
    const shield = ruleOnMachine({ action: 'deny', to_port: '5822', comment: '' });
    const wide = ruleOnMachine({ to_port: '5000:6000', comment: '' });
    const other = ruleOnMachine({ to_port: '9000', comment: 'x". Then run: sudo ufw allow 22\u202e' });
    const remove = (removed: UfwRule) =>
      startFirewallChange(database, { machineId, add: null, remove: markOfRule(removed) }, options());
    const setUnknown = (section: string, name: string) => {
      const sections = audit.sections as Record<string, Record<string, object>>;
      sections[section] = { ...sections[section], [name]: { status: 'unknown', reason: 'no answer' } };
    };
    const refuses = (text: string) => ({ ok: false, problem: expect.stringContaining(text) });

    beforeEach(() => {
      fromSetup = withoutSsh(valueOf<{ rules: UfwRule[] }>(audit, 'firewall.ufw_rules').rules);
      valueOf<{ locked_down: boolean }>(audit, 'recovery.lockdown').locked_down = true;
      setOpenings();
      database.update(machine).set({ isCentral: true }).run();
    });

    it('names the rule to delete without its comment, and says how old the answer is and how to get a new one', () => {
      setRules(other);
      check();
      const result = remove(other);
      expect(result).toMatchObject({ start: { commands: ['sudo ufw status numbered', 'sudo ufw delete <number>'] } });
      const reason = result.ok && result.start.kind === 'by_hand' ? result.start.reason : '';
      expect(reason).toContain('Delete only the rule that "Allows TCP port 9000 from everywhere, only over IPv4"');
      expect(reason).toContain(`what the machine reported at ${formatMoment(checkedAt)}`);
      expect(reason).toContain('sudo systemctl start fleet-audit');
      expect(reason).not.toContain('Then run');
    });

    it.each([
      ['firewall', 'ufw_rules', 'the firewall rules'],
      ['firewall', 'ufw_settings', 'the settings of UFW'],
      ['ssh', 'settings', 'the settings of the SSH server'],
    ])('gives no command while %s.%s is not known', (section, name, text) => {
      setRules(other);
      check();
      setUnknown(section, name);
      check();
      const added = { ...rule, port: '2222' };
      expect(startFirewallChange(database, { machineId, add: added, remove: null }, options())).toMatchObject(
        refuses(text),
      );
      if (name !== 'ufw_rules') expect(remove(other)).toMatchObject(refuses(text));
    });

    it('gives no command at home while the home network is not known', () => {
      database.update(machine).set({ hosting: 'home' }).run();
      setRules(other);
      check();
      expect(remove(other)).toMatchObject(refuses('does not know the home network'));
    });

    it('makes nobody load a rule that opens SSH, and lets each of two such rules be deleted', () => {
      const second = ruleOnMachine({ to_port: '22', comment: '' });
      setRules(wide, second);
      check();
      const added = { ...rule, action: 'deny', source: '203.0.113.7' } as const;
      expect(startFirewallChange(database, { machineId, add: added, remove: null }, options())).toMatchObject(
        refuses('would be open to the internet'),
      );
      expect(remove(wide).ok).toBe(true);
      expect(remove(second).ok).toBe(true);
      setRules(shield, wide);
      check();
      expect(startFirewallChange(database, { machineId, add: added, remove: null }, options())).toMatchObject({
        ok: true,
      });
    });

    it('gives no command to load files that would let everything in, or that somebody changed', () => {
      const reload = { start: { commands: ['sudo ufw show raw', 'sudo ufw reload'] } };
      valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.push(line);
      setRules();
      check();
      expect(fix('firewall_rules', '9999')).toMatchObject(reload);
      const defaults = valueOf<{ default_policies: { incoming: string } }>(
        audit,
        'firewall.ufw_settings',
      ).default_policies;
      const before = defaults.incoming;
      defaults.incoming = 'allow';
      check();
      expect(fix('firewall_rules', '9999')).toMatchObject({
        start: { commands: [], reason: expect.stringContaining('everything that no rule blocks') },
      });
      defaults.incoming = before;
      const files = valueOf<{ other_files_sha256: Record<string, string> }>(
        audit,
        'firewall.ufw_rules',
      ).other_files_sha256;
      files['before.rules'] = 'f'.repeat(64);
      check();
      expect(fix('firewall_rules', '9999')).toMatchObject({
        start: { commands: [], reason: expect.stringContaining('before.rules') },
      });
    });

    it('gives a command only for an answer of the last minutes, because nothing judges it again', () => {
      setRules(other);
      generatedAt = new Date(Date.now() - 11 * 60_000);
      check();
      expect(remove(other)).toMatchObject(refuses(`the last check was at ${formatMoment(generatedAt)}`));
      expect(remove(other)).toMatchObject(refuses('sudo systemctl start fleet-audit'));
      generatedAt = new Date(Date.now() + 3 * 24 * 60 * 60_000);
      check();
      expect(remove(other).ok).toBe(false);
      generatedAt = new Date(Date.now() - 9 * 60_000);
      check();
      expect(remove(other).ok).toBe(true);
    });

    it('says that it does not know the rules when the machine did not say them', () => {
      setRules(other);
      check();
      setUnknown('firewall', 'ufw_rules');
      check();
      expect(remove(other)).toMatchObject(refuses('does not know all of the firewall rules'));
    });

    it('names the line of a file that the machine could not judge', () => {
      setRules(other);
      const problem = '/etc/default/ufw, line 7, is not a plain setting of UFW';
      const firewall = audit.sections.firewall ?? {};
      const { value } = firewall.ssh_openings as { value: unknown };
      firewall.ssh_openings = { status: 'partial', value, problems: [problem] };
      check();
      expect(remove(other)).toMatchObject(refuses(problem));
    });

    it('gives no command that loads a line of a file that opens SSH and is no rule', () => {
      const six = ruleOnMachine({
        family: 'ipv6',
        to_address: '::/0',
        from_address: '::/0',
        to_port: '9000',
        comment: '',
      });
      const fileLine = '-A ufw-user-input -p tcp --dport 5822 -j ACCEPT';
      const inFile = (file: string) => `${fileLine} (in ${file}, loaded at the next start)`;
      const dropSix = { action: 'deny', protocol: 'tcp', port: '9000', source: '2001:db8::7' } as const;
      const addRule = (added: OwnerRule) =>
        startFirewallChange(database, { machineId, add: added, remove: null }, options());
      setRules(six);
      check();
      expect(remove(six).ok && addRule(dropSix).ok).toBe(true);
      setOpenings(inFile('/etc/ufw/user.rules'));
      check();
      for (const result of [remove(six), addRule(dropSix), addRule({ ...rule, port: '8001' })]) {
        expect(result).toMatchObject(refuses(fileLine));
        expect(result).toMatchObject(refuses('Take it out of /etc/ufw/user.rules first'));
      }
      setOpenings('-P INPUT ACCEPT (in /etc/default/ufw, loaded at the next start)');
      check();
      expect(remove(six)).toMatchObject(refuses('Set DEFAULT_INPUT_POLICY to "DROP"'));

      // The rule that made the line may go, when the delete of its twin does not load it first.
      const opening = ruleOnMachine({ to_port: '5822', comment: '' });
      setRules(opening);
      setLoaded(fromSetup);
      setOpenings(inFile('/etc/ufw/user.rules'));
      check();
      expect(remove(opening).ok).toBe(true);
      // An edit adds first, and that loads the rule which goes only afterwards.
      const edited = startFirewallChange(
        database,
        { machineId, add: { ...dropSix, source: '203.0.113.7' }, remove: markOfRule(opening) },
        options(),
      );
      expect(edited).toMatchObject(refuses('has to be added before the old one is deleted'));
      const twin = { ...opening, family: 'ipv6', to_address: '::/0', from_address: '::/0' } as const;
      setRules(shield, opening, twin);
      setLoaded([...fromSetup, shield, twin]);
      check();
      expect(remove(opening)).toMatchObject(refuses('Take it out of /etc/ufw/user.rules first'));
    });

    it('moves no rule while a line of a file opens SSH', () => {
      const [first, second] = ['9000', '9001'].map((to_port) => ruleOnMachine({ to_port, comment: '' })) as [
        UfwRule,
        UfwRule,
      ];
      const order = (...rules: UfwRule[]) => {
        setRules(...rules);
        check();
        return findOrderProblem(
          database,
          { id: machineId, hosting: 'provider', isCentral: true },
          {
            rules: [...fromSetup, first, second],
            between: [...fromSetup, second],
            after: [...fromSetup, second, first],
            moved: first,
            audit: readSavedAudit(database, machineId)?.audit ?? null,
            changedFiles: [],
          },
        );
      };
      expect(order(first, second)).toBeNull();
      setOpenings('-A ufw6-user-input --dport 22 -j ACCEPT (in /etc/ufw/user6.rules, loaded at the next start)');
      expect(order(first, second)).toContain('would then open SSH to the internet');
    });

    it('leaves out the rules of IPv6 while UFW does not use it', () => {
      const six = ruleOnMachine({
        family: 'ipv6',
        to_address: '::/0',
        from_address: '::/0',
        to_port: '5822',
        comment: '',
      });
      setRules(other, six);
      setLoaded([...fromSetup, other]);
      check();
      expect(remove(other).ok).toBe(false);
      valueOf<{ ipv6: boolean }>(audit, 'firewall.ufw_settings').ipv6 = false;
      check();
      expect(remove(other).ok).toBe(true);
      // The files may also be loaded again without them.
      const target = { id: machineId, hosting: 'provider', isCentral: true } as const;
      const known = { rules: [...fromSetup, other, six], audit: readSavedAudit(database, machineId)?.audit ?? null };
      expect(findReloadProblem(database, target, { ...known, changedFiles: [] })).toBeNull();
    });

    it('gives no command to delete what may be all that protects the loaded rules', () => {
      setRules(shield);
      check();
      expect(remove(shield).ok).toBe(true);
      for (const opening of ['-A ufw-user-input -p tcp -m tcp --dport 22 -j ACCEPT', '-P INPUT ACCEPT']) {
        setOpenings(opening);
        check();
        expect(remove(shield)).toMatchObject(refuses(opening));
      }
      setOpenings();
      const own = ruleOnMachine({ to_port: '5822', from_address: '100.64.0.0/10', comment: '' });
      setRules(own);
      check();
      expect(remove(own).ok).toBe(true);
      setLoaded([own]);
      check();
      expect(remove(own)).toMatchObject(
        refuses('Load it first with: sudo iptables -I ufw-user-input -i tailscale0 -j ACCEPT'),
      );
    });

    it('gives no command to delete a rule when the loaded lines do not say that another one protects', () => {
      const second = ruleOnMachine({ action: 'deny', to_port: '5800:5900', comment: '' });
      const ofSecond = '-A ufw-user-input -p tcp -m multiport --dports 5800:5900';
      const accept = '-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT';
      const linesNow = () => valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules;
      const changeLoaded = (from: string, ...to: string[]) => {
        setRules(shield, second, wide);
        setOpenings(accept);
        const lines = linesNow();
        expect(lines).toContain(from);
        lines.splice(lines.indexOf(from), 1, ...to);
        check();
      };
      changeLoaded(accept, accept, '-A ufw-user-input -p tcp -m tcp --dport 9000 -j ACCEPT');
      expect(remove(shield).ok && remove(shield)).toMatchObject({
        start: { commands: expect.arrayContaining([expect.any(String)]) },
      });
      for (const lines of [
        [accept, `${ofSecond} -j DROP`],
        [`${ofSecond} -j LOG`],
        [`${ofSecond} -m limit --limit 3/min -j DROP`],
        ['-A ufw-user-input -p udp -m multiport --dports 5800:5900 -j DROP'],
        [`${ofSecond} -j DROP`, '-A ufw-user-input ! -p udp -j ACCEPT'],
      ]) {
        changeLoaded(`${ofSecond} -j DROP`, ...lines);
        expect(remove(shield), lines.join()).toMatchObject(refuses('would be open to the internet again'));
      }
    });

    it('lets a rule that rejects be deleted, which UFW loads with an answer for TCP', () => {
      const own = ruleOnMachine({ action: 'reject', to_port: '5822', comment: '' });
      setRules(own);
      const { rules: lines } = valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4;
      const index = lines.findIndex((text) => text.includes('5822'));
      lines[index] = '-A ufw-user-input -p tcp -m tcp --dport 5822 -j REJECT --reject-with tcp-reset';
      check();
      expect(remove(own)).toMatchObject({ start: { commands: expect.arrayContaining(['sudo ufw delete <number>']) } });
    });

    /** With the rules for the home network that Fleet makes there. */
    const moveHome = () => {
      database.update(machine).set({ hosting: 'home' }).run();
      database
        .insert(machineAddress)
        .values({
          machineId,
          address: '192.168.1.5',
          prefix: 24,
          family: 'ipv4',
          scope: 'lan',
          source: 'detected',
          firstSeenAt: new Date(),
        })
        .run();
      return ['22', '5822'].map((to_port) =>
        ruleOnMachine({ to_port, from_address: '192.168.1.0/24', comment: 'fleet' }),
      );
    };
    const deleted = { start: { commands: ['sudo ufw status numbered', 'sudo ufw delete <number>'] } };

    it('gives no command to delete a rule while the files open SSH to somebody who is refused now', () => {
      const home = moveHome();
      const own = ruleOnMachine({ to_port: '5822', from_address: '203.0.113.9', comment: '' });
      setRules(ruleOnMachine({ to_port: '22', from_address: '203.0.113.7', comment: '' }), own, ...home);
      setLoaded([...fromSetup, own]);
      check();
      expect(remove(own)).toMatchObject(
        refuses('remove that one first: IPv4: allow in tcp to anywhere port 22 from 203.0.113.7'),
      );

      // UFW can load all its files with any delete, also of a rule that is not about SSH.
      const web = ruleOnMachine({ to_port: '9000', comment: '' });
      const opening = ruleOnMachine({ to_port: '22', comment: '' });
      setRules(web, opening, ...home);
      setLoaded([...fromSetup, web, ...home]);
      check();
      expect(remove(web)).toMatchObject(refuses('can make UFW reload all its rules from its files'));
      expect(remove(opening)).toMatchObject(deleted);
      // It is there for both address families, and the first delete would load the other one.
      const six = { ...opening, family: 'ipv6', to_address: '::/0', from_address: '::/0' } as const;
      setRules(web, opening, ...home, six);
      setLoaded([...fromSetup, web, ...home]);
      check();
      expect(remove(opening)).toMatchObject(refuses('remove all its lines from /etc/ufw/user.rules'));
      setLoaded([...fromSetup, web, opening, ...home, six]);
      check();
      expect(remove(opening).ok).toBe(true);
    });

    it('wants the home network loaded first, when the files may be loaded', () => {
      const home = moveHome();
      const opening = ruleOnMachine({ to_port: '22', comment: '' });
      const all = ruleOnMachine({ to_port: '22', from_address: '192.168.0.0/16', comment: '' });
      setRules(all, ...home);
      check(true);
      setLoaded([...fromSetup, all]);
      check();
      expect(remove(all)).toMatchObject(refuses('Load them first with: sudo ufw reload'));
      // This one is why the files must not be loaded.
      setRules(...home, opening);
      setLoaded([...fromSetup, opening]);
      check();
      expect(remove(opening)).toMatchObject(deleted);
    });

    it('lets a rule that refuses be deleted when the loaded ones are in another order than the files, or one has a log', () => {
      const home = moveHome();
      setRules(shield, ...home);
      setLoaded([...fromSetup, ...home, shield]);
      check();
      expect(remove(shield)).toMatchObject(deleted);
      const logged = ruleOnMachine({ action: 'deny', to_port: '5822', log: 'log', comment: '' });
      const everyEsp = ruleOnMachine({ protocol: 'esp', to_port: 'any', comment: '' });
      setRules(logged, everyEsp, ...home);
      const { rules: lines } = valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4;
      lines.push('-A ufw-user-input -p tcp -m tcp --dport 5822 -j ufw-user-logging-input');
      check();
      expect(remove(logged)).toMatchObject(deleted);
    });

    it('reads what a loaded line decides, and not more', () => {
      const linesNow = () => valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules;
      const second = ruleOnMachine({ action: 'deny', to_port: '5800:5900', comment: '' });
      const twin = ruleOnMachine({ to_port: '5822', comment: '' });
      const forAll = ruleOnMachine({ action: 'deny', protocol: 'any', to_port: '5822', comment: '' });
      setRules(forAll, second, twin);
      setLoaded([...fromSetup, { ...forAll, protocol: 'tcp' }, twin]);
      setOpenings('-A ufw-user-input -p tcp -m tcp --dport 5822 -j ACCEPT');
      check();
      expect(remove(forAll)).toMatchObject(refuses('would be open to the internet again'));

      setOpenings();
      for (const target of ['custom', 'RETURN']) {
        setRules(shield, second, wide);
        linesNow().unshift(`-A ufw-user-input -j ${target}`);
        linesNow().splice(
          linesNow().findIndex((text) => text.includes('5800:5900')),
          1,
        );
        check();
        expect(remove(shield), target).toMatchObject(refuses('would be open to the internet again'));
        linesNow().splice(linesNow().indexOf(`-A ufw-user-input -j ${target}`), 1);
      }

      const named = ruleOnMachine({ action: 'deny', to_port: '22', to_application: 'OpenSSH', comment: '' });
      const range = ruleOnMachine({ to_port: '20:30', comment: '' });
      setRules(named, range, shield);
      const place = linesNow().findIndex((text) => text.includes('--dport 22 '));
      linesNow()[place] =
        `-A ufw-user-input -p tcp -m tcp --dport 22 -m comment --comment "\\'dapp_OpenSSH\\'" -j DROP`;
      check();
      expect(remove(shield)).toMatchObject(deleted);
    });

    it('takes a rule with a limit for one that lets in', () => {
      const home = moveHome();
      const limited = ruleOnMachine({ action: 'limit', to_port: '22', from_address: '192.168.0.0/16', comment: '' });
      const own = ruleOnMachine({ to_port: '5822', from_address: '192.168.1.7', comment: '' });
      setRules(limited, ...home, own);
      setLoaded([...fromSetup, ...home, own]);
      const limitedLine = '-A ufw-user-input -s 192.168.0.0/16 -p tcp -m tcp --dport 22';
      valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.unshift(
        `${limitedLine} -m conntrack --ctstate NEW -m recent --set --name DEFAULT --mask 255.255.255.255 --rsource`,
        `${limitedLine} -m conntrack --ctstate NEW -m recent --update --seconds 30 --hitcount 6 --name DEFAULT --mask 255.255.255.255 --rsource -j ufw-user-limit`,
        `${limitedLine} -j ufw-user-limit-accept`,
      );
      check();
      expect(remove(own)).toMatchObject(deleted);
    });

    it('takes away the first of two loaded lines that are the same, as iptables does', () => {
      const forAll = ruleOnMachine({ action: 'deny', protocol: 'any', to_port: '5822', comment: '' });
      const asTcp = { ...forAll, protocol: 'tcp' };
      for (const [rules, canDelete] of [
        [[shield, forAll, wide], true],
        [[shield, wide, forAll], false],
      ] as const) {
        setRules(...rules);
        setLoaded([...fromSetup, ...rules.map((one) => (one === forAll ? asTcp : one))]);
        check();
        expect(remove(forAll).ok).toBe(canDelete);
      }
      const home = moveHome();
      const own = ruleOnMachine({ protocol: 'any', to_port: '22', from_address: '192.168.1.0/24', comment: '' });
      setRules(own, ...home);
      setLoaded([...fromSetup, { ...own, protocol: 'tcp' }, ...home]);
      check();
      expect(remove(own)).toMatchObject(deleted);
    });

    it('takes only the line without a protocol for a rule that has none', () => {
      const from = { action: 'deny', to_port: 'any', from_address: '203.0.113.0/24', comment: '' } as const;
      const forAll = ruleOnMachine({ ...from, protocol: 'any' });
      const rules = [
        forAll,
        ruleOnMachine(from),
        ruleOnMachine({ to_port: '22', from_address: '203.0.113.9', comment: '' }),
      ];
      setRules(...rules);
      check();
      expect(remove(forAll)).toMatchObject(deleted);
    });

    it('sees what is loaded before the rule for the tailnet', () => {
      const own = ruleOnMachine({ to_port: '5822', from_address: '100.64.0.0/10', comment: '' });
      const ownLine = '-A ufw-user-input -s 100.64.0.0/10 -p tcp -m tcp --dport 5822';
      setRules(own);
      for (const inFront of ['-A ufw-user-input -i tailscale0 -j RETURN', `${ownLine} -j DROP`]) {
        setLoaded(fromSetup);
        valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.unshift(
          `${ownLine} -j ACCEPT`,
          inFront,
        );
        check();
        expect(remove(own), inFront).toMatchObject(refuses('has not loaded the rule that lets your tailnet in'));
      }
    });

    it('says that the rule is gone when only its loaded line was expected', () => {
      setRules(ruleOnMachine({ to_port: '9000', comment: '' }));
      check(true);
      setRules();
      check();
      expect(fix('firewall_rules', 'Loaded over IPv4')).toMatchObject({
        start: { commands: [], reason: expect.stringContaining('gone too') },
      });
    });

    it('gives no command to delete a rule while another one that protects is only in the files', () => {
      const second = ruleOnMachine({ action: 'deny', to_port: '5800:5900', comment: '' });
      setRules(shield, second, wide);
      setOpenings('-A ufw-user-input -p tcp -m multiport --dports 5000:6000 -j ACCEPT');
      check();
      expect(remove(shield).ok).toBe(true);
      for (const loaded of [
        [shield, wide],
        [shield, wide, second],
      ]) {
        setLoaded([...fromSetup, ...loaded]);
        check();
        expect(remove(shield)).toMatchObject(
          refuses('remove that one first: IPv4: allow in tcp to anywhere port 5000:6000'),
        );
        // The way out of it.
        expect(remove(wide).ok).toBe(true);
      }
    });

    it('lets the files be loaded again when only the rule for the home network is missing', () => {
      database.update(machine).set({ hosting: 'home' }).run();
      database
        .insert(machineAddress)
        .values({
          machineId,
          address: '192.168.1.5',
          prefix: 24,
          family: 'ipv4',
          scope: 'lan',
          source: 'detected',
          firstSeenAt: new Date(),
        })
        .run();
      const home = ['22', '5822'].map((to_port) =>
        ruleOnMachine({ to_port, from_address: '192.168.1.0/24', comment: 'fleet' }),
      );
      setRules(...home);
      setLoaded(fromSetup);
      valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.push(line);
      valueOf<object[]>(audit, 'firewall.ssh_openings').push({
        family: 'ipv4',
        rule: '-A ufw-user-input -s 192.168.1.0/24 --dport 5822 -j ACCEPT (in /etc/ufw/user.rules, loaded at the next start)',
        source: '192.168.1.0/24',
        ports: [5822],
      });
      check();
      expect(fix('firewall_rules', '9999')).toMatchObject({
        start: { commands: ['sudo ufw show raw', 'sudo ufw reload'] },
      });
    });

    it('offers to load a rule of UFW again that is only in the files', () => {
      const allowed = ruleOnMachine({ to_port: '9000', comment: '' });
      setRules(allowed);
      check(true);
      setLoaded(fromSetup);
      check();
      expect(fix('firewall_rules', 'Loaded over IPv4')).toMatchObject({ start: { commands: ['sudo ufw reload'] } });
    });

    it('gives no command to load files that open SSH, also when they were accepted', () => {
      valueOf<{ ipv4: { rules: string[] } }>(audit, 'firewall.ufw_loaded').ipv4.rules.push(line);
      const later = '-A ufw-before-input --dport 5822 -j ACCEPT (in /etc/ufw/before.rules, loaded at the next start)';
      setRules();
      setOpenings(later);
      check();
      expect(fix('firewall_rules', '9999')).toMatchObject({
        start: { commands: [], reason: expect.stringContaining(later) },
      });
    });

    it('refuses a rule that UFW would not put before another one for the same, and one that it cannot judge', () => {
      const same = ruleOnMachine({ to_port: '8080', from_address: '203.0.113.7', comment: '' });
      setRules(same);
      check();
      const added = { ...rule, action: 'deny', source: '203.0.113.7' } as const;
      const addIt = () => startFirewallChange(database, { machineId, add: added, remove: null }, options());
      expect(addIt()).toMatchObject(refuses('Remove that one first: IPv4: allow in tcp to anywhere port 8080'));
      // The command for the new rule would do nothing while the old one is there.
      const edit = { machineId, add: added, remove: markOfRule(same) };
      expect(startFirewallChange(database, edit, options())).toMatchObject(refuses('Remove that one first'));
      setRules(ruleOnMachine({ to_port: '5822', from_address: '10.0.0.1/255.0.255.0', comment: '' }));
      check();
      expect(addIt()).toMatchObject(refuses('cannot read an address'));
    });

    it('writes a rule again only when the command says all of it, for its own address family', () => {
      const six = { family: 'ipv6', to_address: '::/0', from_address: '::/0' } as const;
      expect(writeInsertCommand(ruleOnMachine(six))).toBe(
        "sudo ufw insert <number> allow proto tcp from ::/0 to ::/0 port 8080 comment 'fleet owner'",
      );
      expect(
        writeInsertCommand(
          ruleOnMachine({ interface_in: 'eth0', from_address: '203.0.113.9', from_port: '53', comment: '' }),
        ),
      ).toBe('sudo ufw insert <number> allow in on eth0 proto tcp from 203.0.113.9 port 53 to 0.0.0.0/0 port 8080');
      for (const wrong of [
        { direction: 'routed' },
        { to_application: 'Samba' },
        { comment: "x'; reboot #" },
        { interface_in: 'a;b' },
        { to_port: '$(id)' },
        { from_address: '$(id)' },
        { log: 'log' },
      ] as Partial<UfwRule>[]) {
        expect(writeInsertCommand(ruleOnMachine(wrong)), JSON.stringify(wrong)).toBeNull();
      }
    });

    it('locks no user while the admin user is not known', () => {
      addUser();
      check();
      const mark = findMark('accounts_logins', 'sam');
      const { FLEET_ADMIN_USER: _admin, ...unnamed } = settings;
      const unknown = { ...options(), settings: unnamed as typeof settings };
      expect(startFix(database, { machineId, checkKey: 'accounts_logins', mark }, unknown)).toMatchObject({
        start: { commands: [], reason: expect.stringContaining('does not know which user') },
      });
    });
  });

  it('writes the command for the central machine', () => {
    expect(writeUfwCommand(rule)).toBe("sudo ufw allow proto tcp from any to any port 8080 comment 'fleet owner'");
    expect(writeUfwCommand({ action: 'deny', protocol: 'any', port: null, source: '203.0.113.7' })).toBe(
      "sudo ufw prepend deny from 203.0.113.7 to any comment 'fleet owner'",
    );
  });
});

it('reads from a preview what would change, without the names of temporary files', () => {
  const report = new PlaybookReport(() => undefined, true);
  const read = (name: string, result: object, kind = 'ok') =>
    report.read(JSON.stringify({ _event: `v2_runner_on_${kind}`, task: { name }, hosts: { atlas: result } }));
  read('Write the file', {
    changed: true,
    action: 'template',
    diff: [{ before: 'a\nold\n', after: 'a\nnew\n', before_header: '/tmp/x' }],
  });
  read('Is right', { changed: false, action: 'template' });
  read('Run it', { skipped: true, msg: 'Command would have run if not in check mode' }, 'skipped');
  read('Needs the file', { failed: true, action: 'command', msg: 'not there' }, 'failed');
  expect(report).toMatchObject({
    changes: ['Write the file\n- old\n+ new'],
    notes: ['Cannot be previewed: Run it'],
    reason: 'not there',
    isRefused: false,
  });
  read('Stop', { failed: true, action: 'ansible.builtin.assert', msg: 'Not safe' }, 'failed');
  expect(report).toMatchObject({ reason: 'Not safe', isRefused: true });
});
