import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { identifierHistory, location, machine, machineAddress } from '../../src/server/database/schema';
import { seedDatabase } from '../../src/server/seed/seedDatabase';
import { readCentralDetection, refreshCentralMachine } from '../../src/server/setup/centralFacts';
import { readSetup, skipSetupItem } from '../../src/server/setup/readSetup';
import { registerCentralMachine } from '../../src/server/setup/registerCentralMachine';
import { saveReservedNames } from '../../src/server/setup/reservedNames';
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

describe('the first-run setup', () => {
  let database: Database;
  const dataSettings = {
    FLEET_DATA_DIRECTORY: 'does-not-exist',
    FLEET_TAILSCALE_ADDRESS: 'http://127.0.0.1:1',
  };
  const statuses = () => readSetup(database, dataSettings).progress.map(({ status }) => status);

  beforeEach(async () => {
    database = await createDatabase();
    seedDatabase(database, exampleSeedDirectory);
  });

  it('knows what is open, skipped and done', () => {
    expect(statuses()).toEqual(['open', 'open', 'open', 'open', 'open', 'open', 'open', 'open']);
    skipSetupItem(database, 'reserved_names');
    skipSetupItem(database, 'reserved_names');
    expect(statuses()).toEqual(['open', 'skipped', 'open', 'open', 'open', 'open', 'open', 'open']);
    expect(saveReservedNames(database, { text: 'marble', seen: '' }, actor)).toEqual({ ok: true, count: 1 });
    expect(statuses()).toEqual(['open', 'done', 'open', 'open', 'open', 'open', 'open', 'open']);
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
      readSetup(database, { ...dataSettings, FLEET_CENTRAL_LOCATION: code }).installer.location?.city;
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
    expect(readSetup(database, settings)).toMatchObject({
      central: { name: 'atlas', identifier: 'mgt01.nyc' },
      reservedNames: '',
    });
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
