import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, jobStep, machine, role, schedule, sshAccess, updateState } from '../../src/server/database/schema';
import { saveAudit } from '../../src/server/detection/savedAudit';
import { runJobAgain, startRestart, startUpdates } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { resetSchedule, saveSchedule } from '../../src/server/schedules/changeSchedules';
import { listMachineSchedules, listSchedules } from '../../src/server/schedules/listSchedules';
import { spreadOf } from '../../src/server/schedules/timing';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import { describeSections } from '../../src/server/systemDetails/describeSections';
import {
  applyKeptSchedule,
  findUnappliedReason,
  readWantedUpdates,
  saveAppliedUpdates,
  saveApplyProblem,
  saveAutomaticUpdates,
} from '../../src/server/updatesOfMachines/automaticUpdates';
import { findRestartProblem, findUpdatesProblem } from '../../src/server/updatesOfMachines/findUpdatesProblem';
import { readMachineUpdates } from '../../src/server/updatesOfMachines/readMachineUpdates';
import {
  findSystem,
  isListOutdated,
  judgeSupport,
  supportList,
} from '../../src/server/updatesOfMachines/systemSupport';
import {
  findSupportEnd,
  isLeftOut,
  leftOutPackages,
  listInterruptions,
  parseAudit,
  type Audit,
  type JsonValue,
} from '../../src/shared';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { updatesReader } from '../../src/worker/readMachine/readers/updates';
import { runJob } from '../../src/worker/runJob';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const timezone = 'America/Chicago';
const day = 86_400_000;
const now = new Date('2026-12-31T12:00:00Z');

type Sections = Record<string, Record<string, JsonValue>>;
const readSections = (name: string) =>
  (JSON.parse(readFileSync(`tests/recorded/fleetAudit/${name}.json`, 'utf8')) as { sections: Sections }).sections;
const known = (value: JsonValue) => ({ status: 'known', value });

/** The sample of the updates, with some of it changed. */
function makeAudit(updates: Record<string, JsonValue> = {}, others: Sections = {}): Audit {
  const { system, services } = readSections('machine-after-setup');
  const sections = {
    ...(system && { system }),
    ...(services && { services }),
    updates: { ...readSections('later-checks').updates, ...updates },
    ...others,
  };
  const audit = parseAudit({ schema_version: 1, script_version: '1.7.0', generated_at: now.toISOString(), sections });
  if (!audit) throw new Error('The audit of the test has a wrong form');
  return audit;
}

let database: Database;
let settings: WorkerSettings;
let fakes: string;
let machines: ReturnType<typeof prepareMachines>;
let machineId: string;
beforeEach(async () => {
  // Read once for the whole file, by `getWebSettings`.
  vi.stubEnv('FLEET_TIMEZONE', timezone);
  vi.stubEnv('FLEET_ADMIN_USER', 'alex');
  database = await createDatabase();
  fakes = createTemporaryDirectory();
  mkdirSync(join(fakes, 'data'));
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: join(fakes, 'data'),
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_ADMIN_USER: 'alex',
    FLEET_ADMIN_SSH_KEYS: '["ssh-ed25519 AAAAexample alex@example.dev"]',
  });
  await makeMissingFleetKeys(database, settings);
  machines = prepareMachines(database);
  machineId = addManaged('atlas');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function addManaged(name: string, host = '100.64.0.9', fixedId?: string) {
  const { id } = machines.addMachine({ id: fixedId, name, lifecycle: 'active', manageLevel: 'manage' });
  database
    .insert(sshAccess)
    .values({
      machineId: id,
      host,
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  return id;
}

const options = () => ({ actor, settings });
function readAudit(audit: Audit, seenAt = now) {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) throw new Error('The machine of the test is gone');
  database.transaction((transaction) => {
    saveAudit(transaction, machineId, audit, seenAt);
    const outside = { answers: [], problems: [], notChecked: [] };
    updatesReader.read(transaction, { machine: target, audit, seenAt, outside, settings });
  });
  return database.select().from(updateState).where(eq(updateState.machineId, machineId)).get();
}
const page = (at = now) => {
  const updates = readMachineUpdates(database, machineId, settings, at);
  if (!updates) throw new Error('The machine of the test is gone');
  return updates;
};

describe('the updates in an audit', () => {
  it('are saved with what waits, since when, and what the owner has to know', () => {
    expect(readAudit(makeAudit())).toMatchObject({
      securityCount: 1,
      otherCount: 1,
      restartNeeded: true,
      restartReasons: ['linux-image-6.8.0-164-generic'],
      restartNeededSince: new Date('2026-12-28T06:14:00Z'),
      heldPackages: ['docker-ce'],
      paidPlanCount: 4,
      newRelease: 'Ubuntu 26.04 LTS',
      supportEnds: '2029-05-31',
      lastAutoResult: 'succeeded',
    });
    expect(page().found).toMatchObject({ securityCount: 1, areListsOld: false, hasAutoRunFailed: false });
    expect(page().found?.packages.map(({ name }) => name)).toEqual(['openssl', 'tzdata']);
  });

  it('keep how long a package waits, also when a newer version of it came out', () => {
    readAudit(makeAudit());
    const later = new Date(now.getTime() + 5 * day);
    const newer = [
      { name: 'openssl', installed: '3.0.13-0ubuntu3.5', available: '3.0.13-0ubuntu3.7', is_security: true },
    ];
    const state = readAudit(makeAudit({ waiting: known(newer) }), later);
    expect(state?.packages).toEqual([
      expect.objectContaining({ available: '3.0.13-0ubuntu3.7', firstSeenAt: now.toISOString() }),
    ]);
    // Installed meanwhile, and waiting again.
    readAudit(makeAudit({ waiting: known([]) }), later);
    expect(readAudit(makeAudit({ waiting: known(newer) }), later)?.packages[0]?.firstSeenAt).toBe(later.toISOString());
  });

  it.each([
    ['could not tell', { status: 'unknown', reason: 'apt-get failed' }],
    ['told only a part', { status: 'partial', value: [], reason: 'one list is damaged' }],
  ])('are never zero when the machine %s', (_, waiting) => {
    readAudit(makeAudit());
    const state = readAudit(makeAudit({ waiting }));
    expect(state).toMatchObject({ securityCount: null, otherCount: null });
    expect(state?.packages).toHaveLength(2);
    expect(page().found?.securityCount).toBeNull();
  });

  it('are left alone when the audit does not look for updates', () => {
    const { system } = readSections('machine-after-setup');
    const audit = makeAudit({}, { ...(system && { system }), updates: {} });
    expect(readAudit(audit)).toBeUndefined();
    expect(page().found).toBeNull();
  });

  it('say so when the package lists are older than 3 days, or nobody knows how old', () => {
    readAudit(makeAudit({ waiting: known([]) }));
    const refreshed = Date.parse('2026-12-31T06:14:00Z');
    expect(page(new Date(refreshed + 3 * day)).found?.areListsOld).toBe(false);
    expect(page(new Date(refreshed + 3 * day + 1)).found?.areListsOld).toBe(true);
    readAudit(makeAudit({ lists: known({ refreshed_at: null }) }));
    expect(page().found?.areListsOld).toBe(true);
  });

  it('keep since when a package waits while the machine has no lists of packages', () => {
    const before = readAudit(makeAudit())?.packages;
    expect(before?.length).toBeGreaterThan(0);
    const later = new Date(now.getTime() + 40 * day);
    readAudit(makeAudit({ waiting: known([]), lists: known({ refreshed_at: null }) }), later);
    expect(readAudit(makeAudit(), later)?.packages).toEqual(before);
    expect(readAudit(makeAudit({ waiting: known([]) }), later)?.packages).toEqual([]);
  });

  it('forget since when a restart is needed once it is not needed', () => {
    const withoutDate = { restart: known({ needed: true, reasons: [], since: null }) };
    readAudit(makeAudit(withoutDate));
    const later = new Date(now.getTime() + day);
    expect(readAudit(makeAudit(withoutDate), later)?.restartNeededSince).toEqual(now);
    readAudit(makeAudit({ restart: known({ needed: false, reasons: [], since: null }) }), later);
    expect(readAudit(makeAudit(withoutDate), later)?.restartNeededSince).toEqual(later);
  });

  it('are cut when a machine sends too much', () => {
    const many = Array.from({ length: 5000 }, (_, index) => ({
      name: `${index}`.padEnd(1000, 'x'),
      installed: null,
      available: '1',
      is_security: index === 4999,
    }));
    const state = readAudit(makeAudit({ waiting: known(many) }));
    expect(state?.securityCount).toBe(1);
    expect(state?.packages).toHaveLength(2000);
    expect(state?.packages[0]).toMatchObject({ isSecurity: true });
    expect(state?.packages[0]?.name).toHaveLength(200);
  });
});

it('says whether Fleet restarts the machine by itself', () => {
  readAudit(makeAudit());
  expect(page().found?.hasRestartWindow).toBe(false);
  const timing = { cronExpression: '0 3 * * 0', intervalSeconds: null, windowStart: 180, windowEnd: 300 } as const;
  expect(saveSchedule(database, { taskKey: 'restart_window', machineId, enabled: true, timing }, actor)).toEqual({
    ok: true,
  });
  expect(page().found?.hasRestartWindow).toBe(true);
  database.update(machine).set({ manageLevel: 'monitor' }).where(eq(machine.id, machineId)).run();
  expect(page().found?.hasRestartWindow).toBe(false);
});

describe('the support of a system', () => {
  it('ends after its last day, with a warning from 90 days before', () => {
    expect(judgeSupport('2026-12-31', new Date('2026-12-31T23:59:59Z'))).toBe('ends_soon');
    expect(judgeSupport('2026-12-31', new Date('2027-01-01T00:00:00Z'))).toBe('ended');
    expect(judgeSupport('2026-12-31', new Date('2026-10-01T23:59:59Z'))).toBe('supported');
    expect(judgeSupport(null)).toBe('unknown');
  });

  it('is flagged on the page', () => {
    readAudit(makeAudit());
    expect(page().support).toMatchObject({ state: 'supported', endsOn: 'May 31, 2029', outdatedSince: null });
    expect(page(new Date('2029-06-01T00:00:00Z')).support).toMatchObject({
      state: 'ended',
      outdatedSince: 'Dec 31, 2026',
    });
  });

  it('is that of Proxmox on a node, and unknown for a system that is not in the list', () => {
    const node = makeAudit({}, { proxmox: { node: known({ name: 'granite', version: '8.4.1', in_cluster: false }) } });
    expect(findSystem(node)).toMatchObject({ name: 'Proxmox VE 8', supportEnds: '2026-08-31' });
    // The tab System must say the same.
    const { system } = describeSections(node, { disks: null, filesystems: null });
    expect(system?.release).toEqual({ value: { id: 'proxmox', versionId: '8' } });
    expect(findSupportEnd('proxmox', '8')).toBe('2026-08-31');
    const other = makeAudit(
      {},
      { system: { operating_system: known({ name: 'Alpine', id: 'alpine', version_id: '3' }) } },
    );
    expect(findSystem(other)).toBeNull();
  });

  it('has a list that says when it is too old to trust', () => {
    const checked = Date.parse(supportList.checkedOn);
    expect(isListOutdated(supportList, new Date(checked + 183 * day))).toBe(false);
    expect(isListOutdated(supportList, new Date(checked + 184 * day))).toBe(true);
    expect(new Set(supportList.systems.map(({ id, version }) => `${id} ${version}`)).size).toBe(
      supportList.systems.length,
    );
  });
});

describe('the schedule of the automatic updates', () => {
  const setOwn = (values: Partial<typeof schedule.$inferInsert>) => {
    database.delete(schedule).where(eq(schedule.machineId, machineId)).run();
    database
      .insert(schedule)
      .values({ taskKey: 'automatic_updates', machineId, cronExpression: '40 3 * * *', ...values })
      .run();
  };

  it('is that of the system until somebody chooses a time', () => {
    expect(readWantedUpdates(database, machineId)).toEqual({
      isOn: true,
      time: null,
      hasOwnSchedule: false,
      problem: null,
    });
    setOwn({});
    expect(readWantedUpdates(database, machineId)).toMatchObject({ time: '03:40', hasOwnSchedule: true });
    setOwn({ enabled: false });
    expect(readWantedUpdates(database, machineId).isOn).toBe(false);
  });

  it('spreads a time that all machines share, and a window', () => {
    const minutesOf = (time: string | null) => {
      const [hour = 0, minute = 0] = (time ?? '').split(':').map(Number);
      return hour * 60 + minute;
    };
    const spread = spreadOf('automatic_updates', machineId);
    database
      .insert(schedule)
      .values({ taskKey: 'automatic_updates', cronExpression: '30 23 * * *' })
      .onConflictDoNothing()
      .run();
    database
      .update(schedule)
      .set({ cronExpression: '30 23 * * *', intervalSeconds: null })
      .where(and(eq(schedule.taskKey, 'automatic_updates'), isNull(schedule.machineId)))
      .run();
    expect(minutesOf(readWantedUpdates(database, machineId).time)).toBe(Math.floor(23 * 60 + 30 + spread * 60) % 1440);
    setOwn({ windowStart: 1380, windowEnd: 60 });
    expect(minutesOf(readWantedUpdates(database, machineId).time)).toBe(Math.floor(1380 + spread * 120) % 1440);
  });

  it('says that a machine cannot follow a weekly time', () => {
    setOwn({ cronExpression: '40 3 * * 1' });
    expect(readWantedUpdates(database, machineId)).toMatchObject({ isOn: true, time: null });
    expect(findUnappliedReason(database, machineId)).toContain('once a day');
  });

  it('is saved, and shown as not on the machine until the role has written it', () => {
    expect(findUnappliedReason(database, machineId)).toContain('older version');
    const saved = saveAutomaticUpdates(database, { machineId, isOn: true, time: '03:40' }, options());
    expect(saved).toEqual({ ok: true });
    expect(database.select().from(job).get()).toMatchObject({ type: 'apply_update_schedule', status: 'queued' });
    expect(
      database
        .select()
        .from(event)
        .all()
        .map(({ type }) => type),
    ).toContain('schedule_changed');
    expect(page().automatic).toMatchObject({
      wanted: { isOn: true, time: '03:40' },
      notApplied: expect.any(String) as string,
    });
    const own = () => database.select().from(schedule).where(eq(schedule.machineId, machineId)).get();

    // The owner changed it again while the job ran.
    const apply = (time: string) =>
      database.transaction((transaction) =>
        saveAppliedUpdates(transaction, machineId, { isOn: true, time, timezone: 'UTC' }),
      );
    apply('02:00');
    expect(own()?.appliedAt).toBeNull();
    // By an older Fleet, which wrote the time in its own timezone.
    database.transaction((transaction) =>
      saveAppliedUpdates(transaction, machineId, { isOn: true, time: '03:40', timezone }),
    );
    expect(own()?.appliedAt).toBeNull();
    apply('03:40');
    expect(own()?.appliedAt).toBeInstanceOf(Date);
    expect(page().automatic?.notApplied).toBeNull();
  });

  it('stays saved when no job can start, with the reason', () => {
    startUpdates(database, { machineId, scope: 'all' }, options());
    expect(saveAutomaticUpdates(database, { machineId, isOn: false, time: null }, options())).toEqual({ ok: true });
    expect(readWantedUpdates(database, machineId).isOn).toBe(false);
    expect(page().automatic?.notApplied).toBeTruthy();
  });
});

describe('what Fleet changes on which machine', () => {
  it('is nothing on the central machine, a Proxmox node, a machine it only watches and one without a login', () => {
    const problemOf = (id: string) => findUpdatesProblem(database, id, settings);
    expect(problemOf(machineId)).toBeNull();
    const central = machines.addMachine({ name: 'cobalt', lifecycle: 'active', isCentral: true });
    const node = machines.addNode({ name: 'granite', lifecycle: 'active', manageLevel: 'manage' });
    const withoutLogin = machines.addMachine({ name: 'nickel', lifecycle: 'active', manageLevel: 'manage' });
    for (const { id } of [central, node, withoutLogin]) {
      expect(problemOf(id)).not.toBeNull();
      expect(startUpdates(database, { machineId: id, scope: 'all' }, options())).toMatchObject({ ok: false });
      expect(startRestart(database, id, options())).toMatchObject({ ok: false });
      expect(saveAutomaticUpdates(database, { machineId: id, isOn: false, time: null }, options())).toMatchObject({
        ok: false,
      });
      expect(readMachineUpdates(database, id, settings)?.automatic).toBeNull();
    }
    expect(readMachineUpdates(database, central.id, settings)?.commands).not.toEqual([]);
    expect(readMachineUpdates(database, node.id, settings)?.commands).not.toEqual([]);
    database.update(machine).set({ manageLevel: 'monitor' }).where(eq(machine.id, machineId)).run();
    expect(problemOf(machineId)).toContain('only watches');
    expect(database.select().from(job).all()).toEqual([]);
  });

  it('is no restart that would open SSH on a machine whose public SSH is closed', () => {
    const audit = makeAudit();
    const rule = '-A ufw-user-input -j mine (in /etc/ufw/user.rules, line 9, loaded at the next start)';
    const problem = '/etc/default/ufw, line 7, is not a plain setting of UFW';
    const setOpenings = (isLocked: boolean, widens: boolean, problems: string[] = []) => {
      const value = [{ family: 'ipv4', rule, source: null, ports: [5822], widens }];
      audit.sections.firewall = {
        ssh_openings: problems.length > 0 ? { status: 'partial', value, problems } : { status: 'known', value },
      };
      audit.sections.recovery = {
        lockdown: { status: 'known', value: { locked_down: isLocked, confirmed_at: null, restore_goes_back_to: null } },
      };
      readAudit(audit);
      return findRestartProblem(database, machineId, now);
    };
    expect(setOpenings(true, true)).toContain('/etc/ufw/user.rules, line 9');
    expect(setOpenings(true, false)).toBeNull();
    expect(setOpenings(false, true)).toBeNull();
    expect(setOpenings(true, false, [problem])).toContain(problem);
    expect(startRestart(database, machineId, options())).toMatchObject({ ok: false });
  });

  it('is no restart of two machines with the same main role at once', () => {
    const second = addManaged('cobalt', '100.64.0.10');
    expect(startRestart(database, machineId, options())).toMatchObject({ ok: true });
    expect(startRestart(database, second, options())).toMatchObject({
      ok: false,
      problem: expect.stringContaining('atlas') as string,
    });
    const other = database.insert(role).values({ name: 'Mail', code: 'eml', color: 'red' }).returning().get();
    database.update(machine).set({ primaryRoleId: other.id }).where(eq(machine.id, second)).run();
    expect(startRestart(database, second, options())).toMatchObject({ ok: true });
  });
});

describe('a restart after one that did not end well', () => {
  const finishedAt = new Date(now.getTime() - 60_000);
  const addEnded = (id: string, status: 'failed' | 'cancelled') =>
    database
      .insert(job)
      .values({ machineId: id, type: 'restart_machine', status, startedAt: finishedAt, finishedAt })
      .run();

  it.each(['failed', 'cancelled'] as const)('waits until a machine with the same main role was seen: %s', (status) => {
    const second = addManaged('cobalt', '100.64.0.10');
    addEnded(machineId, status);
    readAudit(makeAudit(), new Date(finishedAt.getTime() - 60_000));
    expect(findRestartProblem(database, second, now)).toContain('atlas');
    expect(findRestartProblem(database, machineId, now)).toBeNull();
    expect(findRestartProblem(database, second, new Date(now.getTime() + 2 * day))).toBeNull();
    readAudit(makeAudit(), now);
    expect(findRestartProblem(database, second, now)).toBeNull();
  });
});

describe('the schedule of automatic updates on the pages of schedules', () => {
  const timing = { intervalSeconds: null, cronExpression: '40 3 * * *', windowStart: null, windowEnd: null };
  const target = () => ({ taskKey: 'automatic_updates' as const, machineId });

  it('is refused and not shown where Fleet may not change the machine', () => {
    database.update(machine).set({ manageLevel: 'monitor' }).where(eq(machine.id, machineId)).run();
    expect(saveSchedule(database, { ...target(), timing, enabled: false }, actor)).toMatchObject({
      ok: false,
      problem: expect.stringContaining('only watches') as string,
    });
    const keys = listMachineSchedules(database, machineId).map(({ taskKey }) => taskKey);
    expect(keys).toContain('full_check');
    expect(keys).not.toContain('automatic_updates');
  });

  it('keeps a time that is the one of the default, until a reset', () => {
    // The ID decides how many minutes after the default a machine starts. For one of 60 random IDs that is none.
    machineId = addManaged('cobalt', '100.64.0.10', 'cobalt');
    database.insert(schedule).values({ taskKey: 'automatic_updates', cronExpression: '40 3 * * *' }).run();
    const shown = () =>
      listMachineSchedules(database, machineId).find(({ taskKey }) => taskKey === 'automatic_updates');
    expect(readWantedUpdates(database, machineId).time).toBe('03:56');
    saveSchedule(database, { ...target(), timing, enabled: true }, actor);
    expect(readWantedUpdates(database, machineId)).toMatchObject({ time: '03:40', hasOwnSchedule: true });
    expect(shown()?.usual).not.toBeNull();
    resetSchedule(database, target(), actor);
    expect(readWantedUpdates(database, machineId).hasOwnSchedule).toBe(false);
    expect(shown()?.usual).toBeNull();
  });

  it('is not applied after a change that failed, also when the old time is back', () => {
    saveAutomaticUpdates(database, { machineId, isOn: true, time: '03:00' }, options());
    database.transaction((transaction) => {
      saveAppliedUpdates(transaction, machineId, { isOn: true, time: '03:00', timezone: 'UTC' });
      saveApplyProblem(transaction, machineId, 'The connection broke');
    });
    expect(findUnappliedReason(database, machineId)).toBe('The connection broke');
  });
});

describe('what is left out of the automatic updates', () => {
  it('is the same in the role and in what the page says', () => {
    const template = readFileSync('bootstrap/roles/automatic_updates/templates/52fleet-unattended-upgrades.j2', 'utf8');
    const block = /Package-Blacklist \{([^}]*)\}/.exec(template)?.[1] ?? '';
    expect([...block.matchAll(/^\s*"([^"]+)";/gm)].map(([, name]) => name)).toEqual([...leftOutPackages]);
    expect(template).toContain('Automatic-Reboot "false"');
  });

  it('covers the packages of Docker, of the distribution and of Tailscale', () => {
    expect(['docker-ce', 'docker.io', 'containerd.io', 'containerd', 'runc', 'tailscale'].every(isLeftOut)).toBe(true);
    expect(['openssl', 'libc6', 'rsync'].some(isLeftOut)).toBe(false);
    expect(listInterruptions(['docker-ce', 'rsync'])).toHaveLength(1);
    expect(listInterruptions(['rsync'])).toEqual([]);
  });
});

/**
 * Stands in for a machine: each script that Fleet sends is told apart by what is in it. Those with the whole of `fleet-audit` in them come first. `look` is what the machine says about the
 * installation, and `running` what runs before and, with `running-after`, after it.
 */
const fakeSsh = `for command; do :; done
input=$(cat)
case "$input" in
  *'cat > /run/fleet-updates/install.sh'*) printf '%s' "$input" > "$here/started"
    if [ -e "$here/busy" ]; then rm "$here/busy"; echo state=busy; elif [ -e "$here/unread" ]; then rm "$here/unread"; echo state=unread; else echo state=started; fi ;;
  *'systemctl reboot'*) if [ -e "$here/packages-busy" ]; then echo state=busy; elif [ -e "$here/opening" ]; then echo state=refused; cat "$here/opening"; else echo boot=aaaa-1; echo state=restarting; touch "$here/restarted"; fi ;;
  *'systemctl list-units'*) n=$(cat "$here/lists" 2> /dev/null || echo 0); echo $((n + 1)) > "$here/lists"
    if [ "$n" -gt 0 ] && [ -e "$here/running-after" ]; then cat "$here/running-after"; else cat "$here/running"; fi; echo done ;;
  *'output='*) if [ -e "$here/away" ]; then rm "$here/away"; exit 255; fi; from=$(printf '%s' "$input" | sed -nE 's/^tail -n \\+([0-9]+) .*/\\1/p')
    cat "$here/look"; tail -n "+$from" "$here/log" | head -n 500 > "$here/part"; echo "count=$(wc -l < "$here/part")"; echo output=; cat "$here/part" ;;
  *boot_id*) if [ -e "$here/away" ]; then rm "$here/away"; exit 255; fi; echo boot=bbbb-2 ;;
esac`;

describe('the jobs', () => {
  const write = (name: string, text: string) => writeFileSync(join(fakes, name), text);
  const look = (result: string, facts: string[] = [], lines: string[] = ['Reading package lists...']) => {
    write('look', ['state=inactive', `result=${result}`, ...facts.map((fact) => `fact=${fact}`), ''].join('\n'));
    write('log', `${lines.join('\n')}\n`);
  };
  beforeEach(() => {
    write('ssh', `#!/bin/sh\nhere='${fakes}'\n${fakeSsh}\n`);
    chmodSync(join(fakes, 'ssh'), 0o755);
    write('running', 'service nginx.service\ncontainer shop\n');
    vi.stubEnv('PATH', `${fakes}:${process.env.PATH ?? ''}`);
  });

  async function run() {
    const claimed = claimJob(database, Object.keys(jobDefinitions));
    if (!claimed) throw new Error('No job is in the queue');
    const { signal: stopping } = new AbortController();
    await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping });
    return database.select().from(jobStep).where(eq(jobStep.jobId, claimed.id)).orderBy(asc(jobStep.order)).all()[0];
  }
  const install = (scope: 'security' | 'all' = 'security') => {
    expect(startUpdates(database, { machineId, scope }, options())).toMatchObject({ ok: true });
    return run();
  };

  it('installs, says what still waits, and only reports a needed restart', async () => {
    look('ended 0', [
      'changed rsync:amd64 3.2.8',
      'waiting containerd',
      'waiting openssl',
      'security openssl',
      'security docker.io',
      'waiting tzdata',
      'held curl',
      'restart',
    ]);
    write('away', '');
    const step = await install();
    expect(step).toMatchObject({ status: 'succeeded' });
    const text = `${step?.output} ${step?.error}`;
    expect(text).toContain('Installed:\nrsync:amd64 3.2.8');
    expect(text).toContain('for a reason that the output can have: openssl.');
    expect(text).toContain('Left out, because they interrupt more: docker.io, containerd.');
    expect(text).toContain('Held back on the machine: curl');
    expect(text).toContain('Fleet has not restarted it');
    expect(readFileSync(join(fakes, 'started'), 'utf8')).not.toMatch(
      /systemctl (reboot|restart)|dist-upgrade|full-upgrade/,
    );
    expect(database.select().from(event).all()).toContainEqual(
      expect.objectContaining({ type: 'updates_installed', message: '1 package updated' }),
    );
  }, 20_000);

  it.each([
    ['full / 120', '120 MB are free'],
    ['locked', 'Another program'],
    ['', 'cut off'],
    ['ended 100', 'Not all updates'],
    ['opening open -A x -j ACCEPT', 'that would open SSH to the internet: -A x -j ACCEPT'],
    ['opening unknown no answer', 'cannot tell whether that opens SSH: no answer'],
  ])('fails with the reason when the machine ends with "%s"', async (result, reason) => {
    look(result);
    const step = await install('all');
    expect(step).toMatchObject({ status: 'failed', error: expect.stringContaining(reason) as string });
  });

  it('installs them and names a line that waits in the files of UFW', async () => {
    look('ended 0', ['opening open -A x -j ACCEPT (in /etc/ufw/user.rules, line 3, loaded at the next start)']);
    const step = await install();
    expect(step).toMatchObject({ status: 'succeeded' });
    expect(`${step?.output} ${step?.error}`).toContain('did not load its files with them, because that would open SSH');
    const script = readFileSync(join(fakes, 'started'), 'utf8');
    expect(script.indexOf('fleet-audit --ssh-after-load')).toBeLessThan(script.indexOf('apt-get -o APT::Update'));
  });

  it('does not restart when the machine says at that moment that it opens SSH', async () => {
    write('opening', 'opening=open -A x -j ACCEPT (in /etc/ufw/user.rules, line 3, loaded at the next start)\n');
    startRestart(database, machineId, options());
    expect(await run()).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('would open SSH to the internet: -A x -j ACCEPT') as string,
    });
    expect(existsSync(join(fakes, 'restarted'))).toBe(false);
  });

  it('shows every line of a long output', async () => {
    const lines = Array.from({ length: 1200 }, (_, index) => `line ${index}.`);
    look('ended 100', [], lines);
    const step = await install('all');
    expect(lines.filter((line) => !step?.output.includes(line))).toEqual([]);
  });

  it('names what does not run any more, also when only a part was installed, and saves what was', async () => {
    // The clock jumps each time that somebody looks at it, instead of 3 minutes of waiting.
    let clock = Date.now();
    look('ended 100', ['changed rsync:amd64 3.2.8']);
    write('running-after', 'service nginx.service\n');
    vi.spyOn(Date, 'now').mockImplementation(() => (clock += 4 * 60_000));
    const step = await install('all');
    expect(step).toMatchObject({ status: 'failed', error: expect.stringContaining('container shop') as string });
    expect(step?.error).toContain('Not all updates');
    expect(
      database
        .select()
        .from(event)
        .all()
        .map(({ type }) => type),
    ).toContain('updates_installed');
  });

  it('reads how an installation ended that no job has read, before it starts another one', async () => {
    look('ended 0', ['changed curl:amd64 8.5.1']);
    write('unread', '');
    const step = await install();
    expect(step).toMatchObject({ status: 'succeeded' });
    expect(step?.output).toContain('nobody has read yet');
    expect(step?.output.match(/curl:amd64 8\.5\.1/g)).toHaveLength(2);
  });

  it('waits for an installation that runs already', async () => {
    look('ended 0');
    write('busy', '');
    expect(await install()).toMatchObject({ status: 'succeeded' });
  });

  it('restarts only when nothing is being installed, and waits for the machine', async () => {
    write('packages-busy', '');
    startRestart(database, machineId, options());
    expect(await run()).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('being installed') as string,
    });
    const { id } = database.select().from(job).get() ?? {};
    writeFileSync(join(fakes, 'ssh'), `#!/bin/sh\nhere='${fakes}'\n${fakeSsh.replace('packages-busy', 'never')}\n`);
    write('away', '');
    expect(runJobAgain(database, { jobId: id ?? '', login: null, tryAnyway: false }, options())).toMatchObject({
      ok: true,
    });
    expect(await run()).toMatchObject({ status: 'succeeded' });
  }, 20_000);
});

describe('the pages of schedules', () => {
  const kept = (machineTarget: string | null) => {
    const shown = machineTarget === null ? listSchedules(database) : listMachineSchedules(database, machineTarget);
    return shown.find(({ taskKey }) => taskKey === 'automatic_updates');
  };
  const saveApplied = (id: string, time: string | null) =>
    database.transaction((transaction) => saveAppliedUpdates(transaction, id, { isOn: true, time, timezone: 'UTC' }));

  it('bring a new default to each machine that follows it, and say which do not have it yet', () => {
    const own = addManaged('cobalt', '100.64.0.10');
    expect(kept(machineId)?.applyProblem).toContain('older version');
    saveApplied(machineId, null);
    expect(kept(machineId)?.applyProblem).toBeNull();
    saveAutomaticUpdates(database, { machineId: own, isOn: true, time: '02:00' }, options());
    saveApplied(own, '02:00');
    database.delete(job).run();
    expect(kept(null)?.applyProblem).toBeNull();

    const timing = { intervalSeconds: null, cronExpression: '30 4 * * *', windowStart: null, windowEnd: null };
    const target = { taskKey: 'automatic_updates' as const, machineId: null };
    expect(saveSchedule(database, { ...target, timing, enabled: true }, actor)).toEqual({ ok: true });
    applyKeptSchedule(database, target, options());
    expect(database.select().from(job).all()).toEqual([
      expect.objectContaining({ type: 'apply_update_schedule', machineId }),
    ]);
    expect(kept(null)?.applyProblem).toContain('1 machine does not');
    expect(kept(own)?.applyProblem).toBeNull();
    const weekly = { ...timing, cronExpression: '30 4 * * 1' };
    expect(saveSchedule(database, { ...target, timing: weekly, enabled: true }, actor)).toMatchObject({ ok: false });
  });
});
