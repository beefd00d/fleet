import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { integrationState, schedule, snapshot, sshAccess, updateState } from '../../src/server/database/schema';
import { listMachines } from '../../src/server/machines/listMachines';
import { listMachineUpdates } from '../../src/server/updatesOfMachines/listMachineUpdates';
import { countSecurityUpdates, type WaitingPackage } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const day = 86_400_000;
const now = new Date('2026-12-31T12:00:00Z');
const daysAgo = (days: number) => new Date(now.getTime() - days * day);
const settings = {
  FLEET_ADMIN_USER: 'alex',
  FLEET_ADMIN_SSH_KEYS: [],
  FLEET_DATA_DIRECTORY: '',
  FLEET_TIMEZONE: 'America/Chicago',
};

let database: Database;
let machines: ReturnType<typeof prepareMachines>;
beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  vi.stubEnv('FLEET_TIMEZONE', settings.FLEET_TIMEZONE);
  database = await createDatabase();
  machines = prepareMachines(database);
});

type State = Partial<typeof updateState.$inferInsert>;
type NewMachine = Parameters<typeof machines.addMachine>[0];

/** A machine that Fleet changes, with everything in order unless said otherwise. */
function add(name: string, state: State | null = {}, values: NewMachine = {}) {
  const { id } = machines.addMachine({
    name,
    lifecycle: 'active',
    manageLevel: 'manage',
    createdAt: daysAgo(100),
    ...values,
  });
  database
    .insert(sshAccess)
    .values({
      machineId: id,
      host: '100.64.0.9',
      port: 5822,
      username: 'alex',
      method: 'fleet_key',
      hostKey: 'ssh-ed25519 AAAAexample',
      status: 'working',
    })
    .run();
  if (state) {
    database
      .insert(updateState)
      .values({
        machineId: id,
        securityCount: 0,
        otherCount: 0,
        restartNeeded: false,
        listsRefreshedAt: daysAgo(0.5),
        lastAutoRunAt: daysAgo(0.5),
        lastAutoResult: 'succeeded',
        lastAutoSuccessAt: daysAgo(0.5),
        supportEnds: '2029-05-31',
        checkedAt: now,
        ...state,
      })
      .run();
  }
  return id;
}

const waiting = (days: number, name = 'openssl'): State => {
  const entry: WaitingPackage = {
    name,
    installed: '1',
    available: '2',
    isSecurity: true,
    firstSeenAt: daysAgo(days).toISOString(),
  };
  return { securityCount: 1, packages: [entry] };
};
const list = () => listMachineUpdates(database, settings, now).machines;
const only = () => {
  const [row] = list();
  if (!row) throw new Error('The list is empty');
  return row;
};

describe('how urgent the updates of a machine are', () => {
  it.each<[string, State, string, string[]]>([
    ['nothing', {}, 'none', []],
    ['one that waits a day', waiting(1), 'waiting', []],
    ['only other updates', { otherCount: 4 }, 'waiting', []],
    ['a new need for a restart', { restartNeeded: true, restartNeededSince: daysAgo(6) }, 'waiting', []],
    ['one that waits 3 days', waiting(3), 'warning', ['Security updates wait for over 2 days']],
    ['one that waits 8 days', waiting(8), 'warning', ['Security updates wait for over 7 days']],
    ['one that waits 31 days', waiting(31), 'critical', ['Security updates wait for over 30 days']],
    // Automatic updates leave it out, so they are not at fault.
    ['Docker that waits 3 days', waiting(3, 'docker-ce'), 'waiting', []],
    ['Docker that waits 8 days', waiting(8, 'docker-ce'), 'warning', ['Security updates wait for over 7 days']],
    [
      'automatic updates that fail',
      { lastAutoResult: 'failed', lastAutoSuccessAt: daysAgo(4) },
      'warning',
      ['Automatic updates have not worked for 3 days'],
    ],
    ['one failure', { lastAutoResult: 'failed', lastAutoSuccessAt: daysAgo(1) }, 'none', []],
    [
      'a restart that is needed for long',
      { restartNeeded: true, restartNeededSince: daysAgo(8) },
      'warning',
      ['Restart needed for over 7 days'],
    ],
    ['support that ends soon', { supportEnds: '2027-02-15' }, 'warning', ['Support ends on Feb 15, 2027']],
    ['no support', { supportEnds: '2026-12-30' }, 'critical', ['No security updates since Dec 30, 2026']],
    ['a count that is not known', { securityCount: null, otherCount: null }, 'unknown', []],
    ['old lists', { listsRefreshedAt: daysAgo(4) }, 'unknown', []],
    ['lists of an unknown age', { listsRefreshedAt: null }, 'unknown', []],
    ['a need for a restart that is not known', { restartNeeded: null }, 'unknown', []],
    ['a system without a known end of support', { supportEnds: null }, 'unknown', []],
    [
      'automatic updates that stopped without a trace',
      { lastAutoRunAt: null, lastAutoResult: null, lastAutoSuccessAt: daysAgo(20) },
      'warning',
      ['Automatic updates have not worked for 3 days'],
    ],
    [
      'automatic updates that never ran',
      { lastAutoRunAt: null, lastAutoResult: null, lastAutoSuccessAt: null },
      'warning',
      ['Automatic updates have not worked for 3 days'],
    ],
    ['a held package that waits 3 days', { ...waiting(3), heldPackages: ['openssl'] }, 'waiting', []],
    // It can have installed everything since then.
    [
      'a machine that has not answered for a month',
      { ...waiting(31), checkedAt: daysAgo(30), listsRefreshedAt: daysAgo(30), lastAutoSuccessAt: daysAgo(30) },
      'unknown',
      [],
    ],
  ])('judges %s', (_, state, urgency, reasons) => {
    add('atlas', state);
    expect(only()).toMatchObject({ urgency, reasons });
  });

  it('gives a machine that does not update itself 7 days', () => {
    add('atlas', waiting(3), { manageLevel: 'monitor' });
    expect(only()).toMatchObject({ urgency: 'waiting', automaticIsOn: null, notApplied: null });
  });
});

it('gives a new machine 3 days for its first automatic updates', () => {
  add('atlas', { lastAutoResult: null, lastAutoSuccessAt: null }, { createdAt: daysAgo(1) });
  expect(only()).toMatchObject({ urgency: 'none', reasons: [] });
});

it('misses no end of support on a Proxmox node, whose makers give none yet', () => {
  const { primaryRoleId } = machines.addNode({ name: 'spare', lifecycle: 'draft' });
  add('granite', { supportEnds: null }, { primaryRoleId });
  expect(only()).toMatchObject({ urgency: 'none', supportState: 'unknown' });
});

it('warns about nothing while a machine at home is switched off', () => {
  const id = add('atlas', waiting(31), { alwaysOn: false });
  expect(only().urgency).toBe('critical');
  const device = { name: 'atlas', isOnline: false, lastSeenAt: null, keyExpiresAt: null, isRemoved: false };
  database.insert(snapshot).values({ machineId: id, integration: 'tailscale', payload: device, fetchedAt: now }).run();
  database.insert(integrationState).values({ integration: 'tailscale', lastAttemptAt: now, lastSuccessAt: now }).run();
  expect(only()).toMatchObject({ urgency: 'offline', reasons: [] });
});

it('does not ask the schedule of the central machine, which the installer sets up', () => {
  add('central', waiting(3), { isCentral: true });
  database.insert(schedule).values({ taskKey: 'automatic_updates', enabled: false, intervalSeconds: 86_400 }).run();
  expect(only().urgency).toBe('warning');
});

it('lists every server in use, the most urgent first, and nothing else', () => {
  add('fine');
  add('blind', null);
  add('noted', null, { manageLevel: 'record' });
  add('some', waiting(1));
  add('late', waiting(31));
  add('more', { ...waiting(1), securityCount: 5 });
  add('draft', waiting(31), { lifecycle: 'draft' });
  add('gone', waiting(31), { lifecycle: 'retired' });
  add('router', null, { kind: 'network_device' });
  expect(list().map(({ name, urgency }) => `${name} ${urgency}`)).toEqual([
    'late critical',
    'blind unknown',
    'more waiting',
    'some waiting',
    'fine none',
    'noted not_checked',
  ]);
});

it('says that a machine does not follow its schedule yet, only where Fleet may change it', () => {
  add('atlas');
  add('central', {}, { isCentral: true });
  const [atlas, central] = list();
  expect(atlas).toMatchObject({ automaticIsOn: true, notApplied: expect.stringContaining('older version') as string });
  expect(central).toMatchObject({ isCentral: true, automaticIsOn: null, notApplied: null });
});

it('never counts a zero from old lists, and the dashboard counts the same', () => {
  const id = add('atlas', { listsRefreshedAt: daysAgo(4) });
  const countBoth = () => [
    countSecurityUpdates(only().waiting),
    countSecurityUpdates(listMachines(database)[0]?.updatesWaiting ?? null),
  ];
  expect(countBoth()).toEqual([null, null]);
  database.update(updateState).set({ securityCount: 2 }).where(eq(updateState.machineId, id)).run();
  expect(countBoth()).toEqual([2, 2]);
  database
    .update(updateState)
    .set({ securityCount: 0, listsRefreshedAt: new Date() })
    .where(eq(updateState.machineId, id))
    .run();
  expect(countBoth()).toEqual([0, 0]);
});
