import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { openDatabase, type Database } from '../src/server/database/connection';
import { migrateDatabase } from '../src/server/database/migrate';
import { location, machine, role, snapshot } from '../src/server/database/schema';

export const migrationsDirectory = 'drizzle';
/** Six locations, two of them with the same code, because the full list takes half a second for each test. */
export const exampleSeedDirectory = 'tests/seed';

export function createTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'fleet-unit-'));
  onTestFinished(() => rmSync(directory, { recursive: true }));
  return directory;
}

/** A new, migrated database that is deleted when the test ends. */
export async function createDatabase(directory = createTemporaryDirectory()): Promise<Database> {
  const database = openDatabase(join(directory, 'fleet.sqlite'));
  onTestFinished(() => {
    database.$client.close();
  });
  await migrateDatabase(database, { migrationsDirectory, backupDirectory: join(directory, 'backups') });
  return database;
}

/** What Tailscale said about a machine. The worker judges only machines that something has read. */
export function addTailscaleReading(database: Database, machineId: string, isOnline = true, fetchedAt = new Date()) {
  const payload = { name: 'example', isOnline, lastSeenAt: null, keyExpiresAt: null, isRemoved: false };
  database.insert(snapshot).values({ machineId, integration: 'tailscale', payload, fetchedAt }).run();
}

type NewMachine = typeof machine.$inferInsert;

/** Adds a role and a location, and returns a way to add machines that have both. */
export function prepareMachines(database: Database) {
  const applications = database
    .insert(role)
    .values({ name: 'Applications', code: 'app', color: 'blue' })
    .returning()
    .get();
  const proxmoxNodes = database
    .insert(role)
    .values({ name: 'Proxmox node', code: 'pve', color: 'volcano' })
    .returning()
    .get();
  const trueNas = database.insert(role).values({ name: 'TrueNAS', code: 'nas', color: 'geekblue' }).returning().get();
  const newYork = database
    .insert(location)
    .values({ unlocode: 'US NYC', country: 'US', code: 'nyc', city: 'New York', inUse: true })
    .returning()
    .get();
  const addMachine = (values: Partial<NewMachine> = {}) =>
    database
      .insert(machine)
      .values({ kind: 'vps', primaryRoleId: applications.id, locationId: newYork.id, ...values })
      .returning()
      .get();
  const addNode = (values: Partial<NewMachine> = {}) =>
    addMachine({ kind: 'dedicated', primaryRoleId: proxmoxNodes.id, ...values });
  return { applications, trueNas, newYork, addMachine, addNode };
}
