import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { saveResults } from '../../src/server/checks/saveResults';
import { readSubject } from '../../src/server/checks/subject';
import type { OutsideLook } from '../../src/server/checks/observation';
import { readMachineChecks } from '../../src/server/checks/readChecks';
import { openDatabase, type Database } from '../../src/server/database/connection';
import { migrateDatabase } from '../../src/server/database/migrate';
import { event, expectedState, machine, notification } from '../../src/server/database/schema';
import { notify } from '../../src/server/notifications/notify';
import { countUnread, readPanel } from '../../src/server/notifications/panel';
import { startPanel } from '../../src/server/notifications/startPanel';
import { readPublicSshHistory } from '../../src/server/ssh/publicSshHistory';
import { writeSavedSetting } from '../../src/server/savedSettings';
import { parseWorkerSettings } from '../../src/server/settings';
import { parseAudit, type CheckKey } from '../../src/shared';
import { createFullAudit, setAnswer } from '../systemAudit';
import { createTemporaryDirectory } from '../testDatabase';

const settings = parseWorkerSettings({ NODE_ENV: 'test', FLEET_DATA_DIRECTORY: '/nowhere', FLEET_ADMIN_USER: 'alex' });
const lastMigrationOf030 = '0009_uptime_and_sftp';

/**
 * Made by the code of 0.3.0, as on a Fleet host whose public SSH was never closed: the first check could not read the firewall and nobody
 * looked from outside, and the second look from outside reached both ports. On `app01` the owner accepted the same.
 */
const rows030 = JSON.parse(readFileSync('tests/recorded/database-0.3.0.json', 'utf8')) as Record<
  string,
  Record<string, unknown>[]
>;

async function updateFrom030(): Promise<Database> {
  const directory = createTemporaryDirectory();
  const oldMigrations = join(directory, 'drizzle');
  cpSync('drizzle', oldMigrations, { recursive: true });
  const journalFile = join(oldMigrations, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { tag: string }[] };
  const count = journal.entries.findIndex(({ tag }) => tag === lastMigrationOf030) + 1;
  writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.slice(0, count) }));
  const database = openDatabase(join(directory, 'fleet.sqlite'));
  onTestFinished(() => void database.$client.close());
  const backupDirectory = join(directory, 'backups');
  await migrateDatabase(database, { migrationsDirectory: oldMigrations, backupDirectory });
  const connection = database.$client;
  connection.pragma('foreign_keys = OFF');
  for (const [table, rows] of Object.entries(rows030)) {
    for (const row of rows) {
      const columns = Object.keys(row);
      connection
        .prepare(
          `insert or replace into "${table}" (${columns.map((name) => `"${name}"`).join(', ')}) values (${columns.map(() => '?').join(', ')})`,
        )
        .run(...Object.values(row));
    }
  }
  connection.pragma('foreign_keys = ON');
  await migrateDatabase(database, { migrationsDirectory: 'drizzle', backupDirectory });
  return database;
}

let database: Database;
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-31T03:00:00Z') });
  onTestFinished(() => void vi.useRealTimers());
  database = await updateFrom030();
});

const idOf = (name: string) => {
  const target = database.select().from(machine).where(eq(machine.name, name)).get();
  if (!target) throw new Error(`No machine ${name}`);
  return target.id;
};
const reach = (address: string): OutsideLook => ({
  answers: [22, 5822].map((port) => ({ address, family: 'ipv4', port, answer: 'open', isSsh: true })),
  problems: [],
  notChecked: [],
});

/** The same as 0.3.0 saw. */
function check(name: string, outside: OutsideLook) {
  const audit = createFullAudit();
  setAnswer(audit, 'firewall.ssh_openings', { status: 'unknown', reason: 'no answer' });
  const parsed = parseAudit(audit);
  const target = database
    .select()
    .from(machine)
    .where(eq(machine.id, idOf(name)))
    .get();
  if (!parsed || !target) throw new Error('The recording has another form');
  database.transaction((transaction) =>
    saveResults(
      transaction,
      readSubject(transaction, settings, { machine: target, audit: parsed, outside, now: new Date() }),
    ),
  );
}
const openOf = (name: string) =>
  readMachineChecks(database, idOf(name)).checks.flatMap(({ key, differences }) =>
    differences.map(({ id, actual, firstSeenAt }) => ({ key, id, actual, firstSeenAt })),
  );
const of = (name: string, key: CheckKey) => openOf(name).filter((entry) => entry.key === key);

describe('the first checks after an update from 0.3.0', () => {
  it('tell nothing again and open nothing again', () => {
    const before = database.select().from(notification).all();
    const open = of('atlas', 'ssh_public_ports');
    expect(before).toHaveLength(3);
    expect(open).toHaveLength(2);
    for (let round = 0; round < 2; round += 1) {
      check('atlas', reach('192.0.2.7'));
      check('app01', reach('192.0.2.8'));
    }
    expect(database.select().from(notification).all()).toEqual(before);
    expect(of('atlas', 'ssh_public_ports')).toEqual(open);
    const reopened = database
      .select()
      .from(event)
      .all()
      .filter(({ message }) => message.startsWith('Not as expected'));
    expect(openOf('atlas').map(({ key }) => key)).not.toContain('ssh_listening');
    expect(reopened.filter(({ createdAt }) => createdAt >= new Date('2026-12-31T00:00:00Z'))).toEqual([]);
  });

  it('say that public SSH of the Fleet host was never closed, also after looks from outside that failed', () => {
    const failed: OutsideLook = { answers: [], problems: ['No route to 192.0.2.7'], notChecked: [] };
    check('atlas', failed);
    check('atlas', reach('192.0.2.7'));
    check('atlas', failed);
    check('atlas', reach('192.0.2.7'));
    const found = readMachineChecks(database, idOf('atlas')).checks.find(({ key }) => key === 'ssh_public_ports');
    expect(found?.title).toBe('Public SSH was never closed');
    expect(readPublicSshHistory(database, idOf('atlas'))).toBe('never_closed');
  });

  it('leave a message unread whose finding has another value since then', () => {
    const body = 'Public SSH is closed: Port 22 over IPv4: Open to 203.0.113.9';
    const machineId = idOf('atlas');
    const values = { kind: 'finding', severity: 'critical', machineId, body } as const;
    notify(database, { dedupeKey: `finding:${machineId}:2026-12-28T00:00:00.000Z:x`, title: 'older', ...values });
    const accepted = idOf('app01');
    const dedupeKey = `finding:${accepted}:2026-12-28T00:00:00.000Z:x`;
    notify(database, { ...values, dedupeKey, title: 'accepted', machineId: accepted });
    startPanel(database);
    const isReadOf = (title: string) => readPanel(database).entries.find((entry) => entry.title === title)?.isRead;
    expect(isReadOf('older')).toBe(false);
    expect(isReadOf('accepted')).toBe(true);
  });

  it('show the old messages as read when they are over, with what is still open in the others', () => {
    startPanel(database);
    expect(countUnread(database)).toBe(2);
    check('atlas', reach('192.0.2.7'));
    const { entries } = readPanel(database);
    // As it was sent: nobody can tell any more whether an older version saw public SSH closed.
    const warning = 'Somebody may have broken in. Look at the machine before you change anything.';
    const open = 'Public SSH was never closed: ports 22 and 5822 are open to the internet over IPv4';
    expect(
      entries.map(({ title, body, isRead, isAboutChecks, openFindings }) => ({
        title,
        body,
        isRead,
        isAboutChecks,
        open: openFindings.map(({ text }) => text),
      })),
    ).toEqual([
      // The owner accepted all of it.
      {
        title: 'app01: 3 critical findings',
        body: expect.stringMatching(/^Public SSH is closed: Port 22/) as string,
        isRead: true,
        isAboutChecks: true,
        open: [],
      },
      { title: 'atlas: 2 critical findings', body: warning, isRead: false, isAboutChecks: true, open: [open] },
      // It was about a part of the same thing, which has no finding of its own now.
      { title: 'atlas: a critical finding', body: warning, isRead: false, isAboutChecks: true, open: [open] },
    ]);
  });

  it('count as unread only what comes after the panel', () => {
    startPanel(database);
    const before = countUnread(database);
    const values = { kind: 'recovery', severity: null, machineId: null, title: 'Shop works again', body: 'x' } as const;
    notify(database, { dedupeKey: 'after', ...values });
    startPanel(database);
    expect(countUnread(database)).toBe(before + 1);
  });

  it('leave unread what may still be so, and nothing else', () => {
    const tell = (dedupeKey: string, kind: 'finding' | 'recovery', createdAt: Date) => {
      notify(database, { dedupeKey, kind, severity: null, machineId: null, title: dedupeKey, body: 'x' });
      database.update(notification).set({ createdAt }).where(eq(notification.dedupeKey, dedupeKey)).run();
    };
    const before = new Date('2026-12-29T10:00:00Z');
    const after = new Date('2026-12-29T12:00:00Z');
    tell('monitor-down:over', 'finding', before);
    tell('monitor-up:over', 'recovery', after);
    tell('monitor-down:lasting', 'finding', after);
    tell('monitor-part:lasting', 'recovery', after);
    tell('restart:example', 'finding', before);
    const startedAt = new Date('2026-12-29T11:00:00Z').getTime();
    // What is left of an outage that ended in part has another key.
    const outage = { key: 'another', machineId: null, startedAt, monitorIds: [], incidentIds: [] };
    writeSavedSetting(database, 'uptime_announcements', [outage]);
    startPanel(database);
    const unread = readPanel(database).entries.filter(({ isRead }) => !isRead);
    expect(unread.map(({ title }) => title).sort()).toEqual([
      'atlas: 2 critical findings',
      'atlas: a critical finding',
      'monitor-down:lasting',
      'monitor-part:lasting',
      'restart:example',
    ]);
  });

  it('keep what the owner accepted', () => {
    const readAccepted = () =>
      database
        .select()
        .from(expectedState)
        .where(eq(expectedState.setBy, 'owner'))
        .orderBy(expectedState.checkKey)
        .all();
    const accepted = readAccepted();
    expect(accepted.map(({ checkKey }) => checkKey)).toEqual(['ssh_listening', 'ssh_public_ports']);
    check('app01', reach('192.0.2.8'));
    expect(of('app01', 'ssh_public_ports')).toEqual([]);
    expect(of('app01', 'ssh_listening')).toEqual([]);
    expect(readAccepted()).toEqual(accepted);
  });
});
