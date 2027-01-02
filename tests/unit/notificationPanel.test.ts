import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { acceptCheck, markOfDifference } from '../../src/server/checks/accept';
import { compare } from '../../src/server/checks/compare';
import { endChecks } from '../../src/server/checks/endChecks';
import { listOpenLines, readMachineChecks } from '../../src/server/checks/readChecks';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { Database } from '../../src/server/database/connection';
import { checkResult, machine, notification, role } from '../../src/server/database/schema';
import { findFixProblem } from '../../src/server/fixes/findFixProblem';
import { startFix } from '../../src/server/fixes/startFixes';
import { notify } from '../../src/server/notifications/notify';
import { listMessages, takeMessage } from '../../src/server/notifications/outbox';
import { writeDailySummary } from '../../src/server/notifications/dailySummary';
import {
  countUnread,
  dismiss,
  entriesShown,
  markAllRead,
  markRead,
  readPanel,
  selectUnreadCount,
} from '../../src/server/notifications/panel';
import { parseWorkerSettings } from '../../src/server/settings';
import { parseAudit, trueNasRoleCode, type CheckKey } from '../../src/shared';
import { expectReadableEntries } from '../readableEntries';
import { createFullAudit, valueOf } from '../systemAudit';
import { createDatabase, prepareMachines } from '../testDatabase';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const hour = 3_600_000;

let database: Database;
let machineId: string;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-30T12:00:00Z') });
  database = await createDatabase();
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
  return () => vi.useRealTimers();
});

interface Found {
  users?: string[];
  isFirewallOff?: boolean;
  isGuardOverridden?: boolean;
  problem?: string;
  isSetUp?: boolean;
}

/** A check of the machine, an hour after the one before. */
function check({ users = [], isFirewallOff = false, isGuardOverridden, problem, isSetUp = false }: Found = {}) {
  vi.setSystemTime(Date.now() + hour);
  const audit = createFullAudit();
  for (const name of users) {
    const user = { name, user_id: 1001, group_id: 1001, home: `/home/${name}`, shell: '/bin/bash', password: 'set' };
    valueOf<object[]>(audit, 'accounts.login_users').push(user);
  }
  for (const family of Object.values(valueOf<Record<string, { active: boolean }>>(audit, 'firewall.ufw_loaded'))) {
    family.active = !isFirewallOff;
  }
  if (isGuardOverridden) {
    Object.assign(valueOf<object>(audit, 'recovery.lockdown'), { locked_down: true });
    const guard = { has_program: true, has_settings: true, is_used: false };
    Object.assign(valueOf<object>(audit, 'firewall.package_guard'), guard);
  }
  const parsed = parseAudit(audit);
  const target = database.select().from(machine).get();
  if (!parsed || !target) throw new Error('The recording has another form');
  const outside = { answers: [], problems: [], notChecked: [] };
  database.transaction((transaction) =>
    saveResults(
      transaction,
      readSubject(transaction, settings, {
        machine: target,
        audit: problem ? { problem } : parsed,
        outside,
        now: new Date(),
      }),
      { isSetUp },
    ),
  );
}

/** Only what the tests add is a finding. */
function setUp() {
  check({ isSetUp: true });
  for (const { key, differences } of readMachineChecks(database, machineId).checks) {
    if (differences.length > 0) accept(key);
  }
  database.delete(notification).run();
}

const accept = (checkKey: CheckKey) => {
  const seen = readMachineChecks(database, machineId)
    .checks.filter(({ key }) => key === checkKey)
    .flatMap(({ differences }) => differences.map(({ mark }) => mark));
  const acceptance = { machineId, checkKey, reason: 'I did this', seen };
  expect(acceptCheck(database, acceptance, 'owner@example.dev')).toEqual({ ok: true });
};
const entries = () => readPanel(database).entries;
const newest = () => {
  const [entry] = entries();
  if (!entry) throw new Error('The panel is empty');
  return entry;
};
const openKeys = () => newest().openFindings.map(({ check: { key } }) => key);
const rows = () => database.select().from(notification).orderBy(notification.createdAt).all();

let count = 0;
function tell(values: Partial<Parameters<typeof notify>[1]> = {}) {
  count += 1;
  vi.setSystemTime(Date.now() + 1000);
  const message = { kind: 'recovery', severity: null, machineId: null, title: `Shop works again ${count}`, body: 'x' };
  notify(database, { dedupeKey: `message ${count}`, ...message, ...values } as Parameters<typeof notify>[1]);
}

describe('an entry about findings', () => {
  beforeEach(setUp);

  it('lists each one that is open, with what Fix it needs', () => {
    check({ isFirewallOff: true, users: ['mallory'] });
    expectReadableEntries(database, [/^atlas: 2 critical findings$/]);
    expect(newest()).toMatchObject({ severity: 'critical', isRead: false, isAboutChecks: true });
    expect(newest().machine).toEqual({ id: machineId, name: 'atlas' });
    expect(openKeys().sort()).toEqual(['accounts_logins', 'firewall_on']);
    const shown = readMachineChecks(database, machineId).checks.flatMap(({ key, differences }) =>
      differences.map(({ mark }) => `${key} ${mark}`),
    );
    for (const { check: about, mark, canFix } of newest().openFindings) {
      expect(shown).toContain(`${about.key} ${mark}`);
      expect(about).toMatchObject({ machineId, machineName: 'atlas' });
      expect(canFix).toBe(true);
    }
  });

  it('has no Fix it where the server refuses the fix, and only there', () => {
    const readOpen = () =>
      listOpenLines(database, new Set([machineId])).flatMap(({ key, differences }) =>
        differences.map(({ canFix, ...difference }) => {
          const finding = { machineId, checkKey: key, mark: markOfDifference(difference) };
          const start = startFix(database, finding, { actor: 'owner@example.dev', settings });
          const isRefused = !start.ok && start.problem.startsWith('Fleet cannot fix this finding');
          expect(isRefused, key).toBe(!canFix);
          expect(findFixProblem(database, finding) === null, key).toBe(canFix);
          return [key, canFix] as const;
        }),
      );
    check({ isFirewallOff: true, isGuardOverridden: true });
    expect(readOpen()).toContainEqual(['firewall_on', true]);
    expect(readOpen()).toContainEqual(['firewall_package_guard', false]);
    // Fleet has no login on a TrueNAS system.
    const trueNas = database.select().from(role).where(eq(role.code, trueNasRoleCode)).get();
    database.update(machine).set({ primaryRoleId: trueNas?.id }).run();
    expect(readOpen()).toContainEqual(['firewall_on', false]);
    expect(readOpen().every(([, canFix]) => !canFix)).toBe(true);
  });

  it('cannot be dismissed while one of them is open, and can when the last one is repaired or accepted', () => {
    check({ isFirewallOff: true, users: ['mallory'] });
    const { id } = newest();
    const refusal = { ok: false, problem: expect.stringContaining('still open') as string };
    expect(dismiss(database, id)).toEqual(refusal);
    check({ users: ['mallory'] });
    expect(openKeys()).toEqual(['accounts_logins']);
    expect(dismiss(database, id)).toEqual(refusal);
    expect(rows()[0]?.dismissedAt).toBeNull();
    accept('accounts_logins');
    expect(openKeys()).toEqual([]);
    expect(dismiss(database, id)).toEqual({ ok: true });
    expect(entries()).toEqual([]);
  });

  describe('a message of 0.3.0, which has only its text', () => {
    const tellOld = (body: string) =>
      database
        .update(notification)
        .set({ findings: null, body, createdAt: new Date(Date.now() + 1000) })
        .run();
    const setDifferences = (change: object) => {
      const where = eq(checkResult.checkKey, 'accounts_logins');
      const row = database.select().from(checkResult).where(where).get();
      const differences = (row?.differences ?? []).map((entry) => ({ ...entry, ...change }));
      database.update(checkResult).set({ differences }).where(where).run();
    };

    it('finds what it said is gone by the words of that version', () => {
      check({ users: ['mallory'] });
      setDifferences({ expected: 'alex', actual: null });
      tellOld('Only known users can log in: not there any more: alex');
      expect(openKeys()).toEqual(['accounts_logins']);
      expect(newest().isOver).toBe(false);
    });

    it('does not claim that it is over when the value changed since', () => {
      check({ users: ['mallory'] });
      const openSince = new Date().toISOString();
      setDifferences({ openSince, firstSeenAt: new Date(Date.now() + hour).toISOString() });
      tellOld('Only known users can log in: an older value');
      expect(newest()).toMatchObject({ isOver: false, openFindings: [] });
      check();
      expect(newest().isOver).toBe(true);
    });
  });

  it('stays open while the machine does not answer', () => {
    check({ users: ['mallory'] });
    check({ problem: 'no answer in time' });
    expect(openKeys()).toEqual(['accounts_logins']);
    expect(dismiss(database, newest().id).ok).toBe(false);
  });

  it('stays open when the thing changes without a message of its own, until it ends', () => {
    check({ users: ['mallory'] });
    const row = database.select().from(checkResult).where(eq(checkResult.checkKey, 'accounts_logins')).get();
    const open = row?.differences ?? [];
    const [told] = open;
    const later = new Date(Date.now() + hour);
    const item = {
      id: told?.id ?? '',
      value: 'another value',
      severity: 'warning',
      meaning: 'x',
      expected: null,
    } as const;
    const { differences } = compare(
      'accounts_logins',
      { items: [item], problem: null, notChecked: null },
      { expected: [], open, now: later },
    );
    expect(differences).toMatchObject([{ firstSeenAt: later.toISOString(), openSince: told?.firstSeenAt }]);
    database.update(checkResult).set({ differences }).where(eq(checkResult.checkKey, 'accounts_logins')).run();
    expect(openKeys()).toEqual(['accounts_logins']);
    expect(dismiss(database, newest().id).ok).toBe(false);
  });

  it('is over when the thing went away, also when it came back, which has an entry of its own', () => {
    check({ users: ['mallory'] });
    check();
    check({ users: ['mallory'] });
    expect(entries().map(({ openFindings }) => openFindings.length)).toEqual([1, 0]);
    const [, old] = entries();
    expect(dismiss(database, old?.id ?? '')).toEqual({ ok: true });
  });

  it('is over when the check ends, or Fleet does not check the machine any more', () => {
    check({ users: ['mallory'] });
    database.update(machine).set({ manageLevel: 'record' }).run();
    expect(openKeys()).toEqual([]);
    database.update(machine).set({ manageLevel: 'manage' }).run();
    expect(openKeys()).toEqual(['accounts_logins']);
    database.transaction((transaction) => endChecks(transaction, machineId, ['accounts_logins']));
    expect(openKeys()).toEqual([]);
  });
});

describe('reading and dismissing', () => {
  it('count what is unread, one by one and all at once, and leave alone what came later', () => {
    tell();
    tell();
    tell();
    expect(countUnread(database)).toBe(3);
    const [last, middle] = entries();
    markRead(database, middle?.id ?? '');
    expect(countUnread(database)).toBe(2);
    expect(entries().map(({ isRead }) => isRead)).toEqual([false, true, false]);
    tell();
    expect(markAllRead(database, last?.id ?? '')).toEqual({ ok: true });
    expect(entries().map(({ isRead }) => isRead)).toEqual([false, true, true, true]);
    expect(countUnread(database)).toBe(1);
    expect(dismiss(database, newest().id)).toEqual({ ok: true });
    expect(countUnread(database)).toBe(0);
    expect(entries()).toHaveLength(3);
  });

  it('say so when there is no such message', () => {
    expect(dismiss(database, 'x').ok).toBe(false);
    expect(markAllRead(database, 'x').ok).toBe(false);
  });

  it('change nothing about sending, the daily summary and the page of the messages', () => {
    tell({ kind: 'finding', severity: 'critical', title: 'The disk fails' });
    tell({ kind: 'finding', severity: 'warning', title: 'The certificate expires' });
    const before = rows();
    const pageBefore = listMessages(database);
    for (const { id } of entries()) {
      markRead(database, id);
      dismiss(database, id);
    }
    expect(entries()).toEqual([]);
    expect(listMessages(database)).toEqual(pageBefore);
    const without = (list: typeof before) =>
      list.map((row) => ({ ...row, readAt: null, dismissedAt: null, updatedAt: null }));
    expect(without(rows())).toEqual(without(before));
    expect(takeMessage(database, 'ntfy')).toMatchObject({ title: 'The disk fails' });
    expect(database.transaction((transaction) => writeDailySummary(transaction))).toBe(true);
    expect(newest()).toMatchObject({ kind: 'daily_summary', body: 'The certificate expires' });
  });

  it('shows the newest 100 and says when there are more', () => {
    for (let index = 0; index < entriesShown; index += 1) tell({ title: `Message number ${index}` });
    expect(readPanel(database)).toMatchObject({ hasMore: false });
    tell({ title: 'The newest' });
    const { entries: shown, hasMore } = readPanel(database);
    expect(shown).toHaveLength(entriesShown);
    expect(hasMore).toBe(true);
    expect(shown[0]?.title).toBe('The newest');
    expect(shown.at(-1)?.title).toBe('Message number 1');
    dismiss(database, shown[0]?.id ?? '');
    expect(readPanel(database)).toMatchObject({ hasMore: false });
  });

  it('keeps the entry of a machine that was deleted', () => {
    tell({ machineId, kind: 'finding', findings: [{ key: 'firewall_on', idMark: 'x', firstSeenAt: 'y' }] });
    database.delete(machine).where(eq(machine.id, machineId)).run();
    expect(newest()).toMatchObject({ machine: null, openFindings: [] });
  });
});

it('counts only the rows that are unread, because the number is on every page', () => {
  const plan = database.$client.prepare(`explain query plan ${selectUnreadCount(database).toSQL().sql}`).all();
  expect(JSON.stringify(plan)).toContain('USING INDEX notification_unread_index');
});
