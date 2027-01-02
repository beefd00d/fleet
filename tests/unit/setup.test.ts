import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { identifierHistory, location, machine, machineAddress, setting } from '../../src/server/database/schema';
import { releaseReservation } from '../../src/server/machines/labelRules';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { readCentralDetection, refreshCentralMachine } from '../../src/server/setup/centralFacts';
import { changeSkipped, describeKeys, readGettingStarted } from '../../src/server/setup/gettingStarted';
import { readCentralRegistration } from '../../src/server/setup/readCentralRegistration';
import { registerCentralMachine } from '../../src/server/setup/registerCentralMachine';
import { listReservedNames, saveReservedNames } from '../../src/server/setup/reservedNames';
import { createDatabase, createTemporaryDirectory, exampleSeedDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
const now = Date.parse('2026-12-29T12:00:00Z');
const hour = 60 * 60 * 1000;

function writeAudit(generatedAt: number, schemaVersion = 1): string {
  const directory = createTemporaryDirectory();
  const found = (address: string, scope: string, family = 'ipv4') => ({
    address,
    family,
    interface: 'eth0',
    prefix_length: 24,
    scope,
  });
  const value = [
    found('192.0.2.10', 'public'),
    found('192.0.2.11', 'public'),
    found('100.64.0.10', 'tailnet'),
    found('172.17.0.1', 'docker'),
  ];
  const audit = {
    schema_version: schemaVersion,
    generated_at: new Date(generatedAt).toISOString(),
    sections: {
      system: { operating_system: { status: 'known', value: { name: 'Example Linux 1' } } },
      network: { addresses: { status: 'known', value } },
    },
  };
  writeFileSync(join(directory, 'latest.json'), JSON.stringify(audit));
  return directory;
}

describe('readCentralDetection', () => {
  it('takes the addresses that reach this machine', () => {
    const { addresses } = readCentralDetection(writeAudit(now - hour), now)?.detection ?? {};
    expect(addresses?.found.map(({ address }) => address)).toEqual(['192.0.2.10', '192.0.2.11', '100.64.0.10']);
  });

  it('gives nothing when the audit is old, unknown, broken or not there', () => {
    const broken = createTemporaryDirectory();
    writeFileSync(join(broken, 'latest.json'), '{');
    expect(readCentralDetection(writeAudit(now - 4 * hour), now)).toBeNull();
    expect(readCentralDetection(writeAudit(now, 2), now)).toBeNull();
    expect(readCentralDetection(broken, now)).toBeNull();
    expect(readCentralDetection(createTemporaryDirectory(), now)).toBeNull();
    expect(readCentralDetection(undefined, now)).toBeNull();
  });
});

describe('getting started', () => {
  let database: Database;
  const dataSettings = {
    FLEET_DATA_DIRECTORY: 'does-not-exist',
    FLEET_TAILSCALE_ADDRESS: 'http://127.0.0.1:1',
    FLEET_PORKBUN_ADDRESS: 'http://127.0.0.1:1',
    FLEET_IPLOCATE_ADDRESS: 'http://127.0.0.1:1',
  };
  const read = () => readGettingStarted(database, dataSettings);
  const openKeys = () => read().flatMap(({ key, isSkipped }) => (isSkipped ? [] : [key]));
  const reserve = (text: string, seen: string) => saveReservedNames(database, { text, seen }, actor);
  const others = ['central_machine', 'tailscale', 'porkbun', 'dokploy', 'heartbeat', 'log_servers', 'location_lookup'];

  beforeEach(async () => {
    database = await createDatabase();
    seedDatabase(database, exampleSeedDirectory);
  });

  it('lists only what is not done, and keeps what was skipped apart', () => {
    expect(openKeys()).toEqual([
      'central_machine',
      'reserved_names',
      'tailscale',
      'porkbun',
      'dokploy',
      'heartbeat',
      'log_servers',
      'location_lookup',
    ]);
    expect(read().every(({ state, problem }) => state === 'missing' && problem === null)).toBe(true);
    changeSkipped(database, 'reserved_names', true);
    changeSkipped(database, 'reserved_names', true);
    expect(openKeys()).toEqual(others);
    expect(read()).toContainEqual(expect.objectContaining({ key: 'reserved_names', isSkipped: true }));
    changeSkipped(database, 'reserved_names', false);
    expect(openKeys()).toContain('reserved_names');
    expect(reserve('marble', '')).toEqual({ ok: true, count: 1 });
    expect(read().map(({ key }) => key)).toEqual(others);
  });

  it('refuses an item that is not on the list', () => {
    expect(changeSkipped(database, 'constructor', true)).toMatchObject({ ok: false });
    expect(database.select().from(setting).where(eq(setting.key, 'setup_skipped_items')).all()).toEqual([]);
  });

  it('keeps what was skipped next to an item of another version', () => {
    database
      .insert(setting)
      .values({ key: 'setup_skipped_items', value: ['tailscale', 'unknown'] })
      .run();
    expect(openKeys()).not.toContain('tailscale');
    changeSkipped(database, 'porkbun', true);
    expect(openKeys()).toEqual([
      'central_machine',
      'reserved_names',
      'dokploy',
      'heartbeat',
      'log_servers',
      'location_lookup',
    ]);
  });

  it('does not ask for reserved names again when the list is emptied or its last name comes to Fleet', () => {
    reserve('marble', '');
    reserve('', 'marble');
    expect(openKeys()).toEqual(others);

    changeSkipped(database, 'reserved_names', false);
    reserve('atlas', '');
    database.transaction((transaction) => {
      const { id: machineId } = transaction.insert(machine).values({ name: 'atlas', kind: 'vps' }).returning().get();
      releaseReservation(transaction, { machineId, name: 'atlas', identifier: null });
    });
    expect(listReservedNames(database)).toEqual([]);
    expect(openKeys()).toEqual(others);
  });

  it.each([
    { state: 'missing', check: null, expected: { state: 'missing', problem: null } },
    { state: 'set', check: null, expected: { state: 'untested', problem: null } },
    { state: 'set', check: { problems: [] }, expected: { state: 'done', problem: null } },
    { state: 'set', check: { problems: ['First', 'Second'] }, expected: { state: 'failing', problem: 'First' } },
  ] as const)('describes keys that are $state with the test $check', ({ state, check, expected }) => {
    expect(describeKeys({ state, check: check && { problems: [...check.problems] } })).toEqual(expected);
  });

  it('says that keys that cannot be opened do not work', () => {
    const { state, problem } = describeKeys({ state: 'unreadable', check: null });
    expect(state).toBe('failing');
    expect(problem).toContain('secret key');
  });

  it('never drops a reserved name that the owner did not see', () => {
    const save = (text: string, seen: string) => saveReservedNames(database, { text, seen }, actor);
    expect(save('marble', '')).toMatchObject({ ok: true });
    expect(save('copper', '')).toMatchObject({ ok: false });
    expect(save('copper\nmarble', '')).toEqual({ ok: true, count: 2 });
    expect(save('copper', 'copper\nmarble')).toEqual({ ok: true, count: 1 });
  });

  it('suggests the place of the installer only when it is sure', () => {
    const suggested = (code: string) =>
      readCentralRegistration(database, { ...dataSettings, FLEET_CENTRAL_LOCATION: code }).installer.location?.city;
    expect(suggested('nyc')).toBe('New York');
    expect(suggested('dal')).toBe('Dallas');
    expect(suggested('zzz')).toBeUndefined();
    database.update(location).set({ common: false }).run();
    expect(suggested('dal')).toBeUndefined();
  });

  it('registers this machine once, with the name of the installer', () => {
    saveReservedNames(database, { text: 'atlas mgt01.nyc', seen: '' }, actor);
    const newYork = database.select().from(location).where(eq(location.city, 'New York')).get();
    const input = { name: 'other', kind: 'vps', locationId: newYork?.id ?? '', identifier: 'mgt01.nyc' } as const;
    const settings = { ...dataSettings, FLEET_CENTRAL_NAME: 'atlas', FLEET_AUDIT_DIRECTORY: writeAudit(Date.now()) };
    expect(registerCentralMachine(database, input, settings, actor)).toMatchObject({ ok: true });
    expect(readCentralRegistration(database, settings).central).toMatchObject({
      name: 'atlas',
      identifier: 'mgt01.nyc',
    });
    expect(listReservedNames(database)).toEqual([]);
    const primary = database.select().from(machineAddress).where(eq(machineAddress.isPrimary, true)).all();
    expect(primary.map(({ address }) => address).sort()).toEqual(['100.64.0.10', '192.0.2.10']);
    expect(registerCentralMachine(database, input, settings, actor)).toMatchObject({ ok: false });
    expect(database.select().from(machine).get()).toMatchObject({ os: 'Example Linux 1', specsSource: 'detected' });
  });

  it('refreshes this machine only with an answer that is new enough', () => {
    const refresh = (directory?: string) => refreshCentralMachine(database, directory);
    expect(() => refresh(createTemporaryDirectory())).not.toThrow();
    const newYork = database.select().from(location).where(eq(location.city, 'New York')).get();
    const input = { name: 'atlas', kind: 'vps', locationId: newYork?.id ?? '', identifier: 'mgt01.nyc' } as const;
    expect(registerCentralMachine(database, input, {}, actor)).toMatchObject({ ok: true });
    expect(() => refresh()).not.toThrow();
    expect(() => refresh(createTemporaryDirectory())).toThrow();
    expect(() => refresh(writeAudit(Date.now() - 4 * hour))).toThrow('too old');
    expect(() => refresh(writeAudit(Date.now() + hour))).toThrow('in the future');
    expect(database.select().from(machine).get()).toMatchObject({ specsSource: 'none' });
    refresh(writeAudit(Date.now()));
    expect(database.select().from(machine).get()).toMatchObject({ os: 'Example Linux 1' });
    expect(database.select().from(machineAddress).all()).toHaveLength(3);
  });

  it('keeps the identifier that the machine had before Fleet blocked', () => {
    saveReservedNames(database, { text: 'marble app05.nyc', seen: '' }, actor);
    const newYork = database.select().from(location).where(eq(location.city, 'New York')).get();
    const input = { name: 'marble', kind: 'vps', locationId: newYork?.id ?? '', identifier: 'mgt01.nyc' } as const;
    expect(registerCentralMachine(database, input, {}, actor)).toMatchObject({ ok: true });
    expect(database.select().from(identifierHistory).all()).toMatchObject([{ identifier: 'app05.nyc' }]);
  });
});
