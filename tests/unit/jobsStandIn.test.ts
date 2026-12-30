import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { machineAddress } from '../../src/server/database/schema';
import { createJobsStandIn, playedPorts, playedRefusedUsername } from '../../src/server/jobs/jobsStandIn';
import { fingerprintSchema, startSetupSchema, type SetupStart } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const readingTime = 5000;
const halfAnHour = 30 * 60 * 1000;
const password = 'correct horse battery staple';

// The times of a job are written in the timezone of the settings.
beforeEach(() => vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev'));

async function prepare() {
  const database = await createDatabase();
  const { addMachine } = prepareMachines(database);
  const { id: machineId } = addMachine({ name: 'atlas', lifecycle: 'draft' });
  return { database, addMachine, machineId, addressId: addAddress(database, machineId) };
}

const addAddress = (database: Database, machineId: string) =>
  database
    .insert(machineAddress)
    .values({
      machineId,
      address: '192.0.2.10',
      family: 'ipv4',
      scope: 'public',
      source: 'entered',
      firstSeenAt: new Date(),
    })
    .returning()
    .get().id;

function playWith(database: Database, machineId: string, addressId: string) {
  let time = Date.parse('2026-12-30T12:00:00Z');
  const engine = createJobsStandIn({ isProduction: false, now: () => time });
  const connection = { addressId, port: 22, username: 'root' };
  const read = (port = 22) => {
    const result = engine.startHostKeyReading(database, { machineId, connection: { ...connection, port } });
    time += readingTime;
    return result.ok ? engine.readJob(result.jobId) : null;
  };
  const start = (changes: Partial<SetupStart> = {}) =>
    engine.startSetup(database, {
      machineId,
      connection,
      fingerprint: engine.readMachineAccess(database, machineId)?.ways[0]?.fingerprint ?? '',
      login: { method: 'password', password, sudoPassword: null },
      tryAnyway: false,
      ...changes,
    });
  return { engine, connection, read, start, pass: (milliseconds: number) => (time += milliseconds) };
}

describe('the stand-in for the job engine', () => {
  it('reads a fingerprint and starts a setup with it', async () => {
    const { database, machineId, addressId } = await prepare();
    const { engine, read, start } = playWith(database, machineId, addressId);
    expect(read()?.state).toBe('succeeded');
    const fingerprint = engine.readMachineAccess(database, machineId)?.ways[0]?.fingerprint;
    expect(fingerprintSchema.safeParse(fingerprint).success).toBe(true);
    const result = start();
    expect(result.ok && engine.readJob(result.jobId)?.state).toBe('queued');
    expect(start()).toMatchObject({ ok: false });
  });

  it('keeps no password', async () => {
    const { database, machineId, addressId } = await prepare();
    const { engine, read, start } = playWith(database, machineId, addressId);
    read();
    const result = start();
    const answers = [
      result,
      result.ok && engine.readJob(result.jobId),
      engine.listMachineJobs(machineId),
      engine.readMachineAccess(database, machineId),
    ];
    expect(result.ok).toBe(true);
    expect(JSON.stringify(answers)).not.toContain(password);
  });

  it('refuses another fingerprint than the one that the owner saw', async () => {
    const { database, machineId, addressId } = await prepare();
    const { read, start } = playWith(database, machineId, addressId);
    read();
    expect(start({ fingerprint: `SHA256:${'A'.repeat(43)}` })).toMatchObject({ ok: false });
  });

  it('says why nothing answered', async () => {
    const { database, machineId, addressId } = await prepare();
    const { read } = playWith(database, machineId, addressId);
    const job = read(playedPorts.noAnswer);
    expect(job?.state).toBe('failed');
    expect(job?.steps[0]?.note).toContain('did not answer');
  });

  it('asks before a third login after two refused ones, until half an hour has passed', async () => {
    const { database, machineId, addressId } = await prepare();
    const { engine, connection, read, start, pass } = playWith(database, machineId, addressId);
    read();
    const refused = { connection: { ...connection, username: playedRefusedUsername } };
    expect(start(refused).ok).toBe(true);
    expect(start(refused).ok).toBe(true);
    expect(engine.readMachineAccess(database, machineId)?.refusedLogins).toBe(2);
    expect(start(refused)).toMatchObject({ ok: false });
    expect(start({ ...refused, tryAnyway: true }).ok).toBe(true);
    pass(halfAnHour);
    expect(start().ok).toBe(true);
  });

  it('refuses an address of another machine, and machines that cannot be set up', async () => {
    const { database, addMachine, machineId, addressId } = await prepare();
    const { engine, connection } = playWith(database, machineId, addressId);
    const other = addMachine({ name: 'copper', lifecycle: 'draft' });
    expect(engine.startHostKeyReading(database, { machineId: other.id, connection })).toMatchObject({ ok: false });
    const waiting = addMachine({ name: 'delta', lifecycle: 'awaiting_ip' });
    const node = addMachine({ name: 'ember', lifecycle: 'draft', kind: 'proxmox_node' });
    const central = addMachine({ name: 'fabric', lifecycle: 'active', isCentral: true });
    for (const { id } of [waiting, node, central]) {
      expect(engine.readMachineAccess(database, id)?.problem).toEqual(expect.any(String));
      expect(engine.createJoinKey(database, id).ok).toBe(false);
    }
  });

  it('plays nothing in production', async () => {
    const { database, machineId, addressId } = await prepare();
    const engine = createJobsStandIn({ isProduction: true });
    const connection = { addressId, port: 22, username: 'root' };
    expect(engine.readMachineAccess(database, machineId)).toMatchObject({
      problem: expect.any(String) as string,
      publicKeys: null,
    });
    expect(engine.startHostKeyReading(database, { machineId, connection }).ok).toBe(false);
    expect(engine.createJoinKey(database, machineId).ok).toBe(false);
    const login = { method: 'password' as const, password, sudoPassword: null };
    const fingerprint = `SHA256:${'A'.repeat(43)}`;
    expect(engine.startSetup(database, { machineId, connection, fingerprint, login, tryAnyway: true }).ok).toBe(false);
  });
});

describe('an input that is refused', () => {
  it('is described without the password, because the description goes to the log', () => {
    const secret = `${password}\nsecond line`;
    const { success, error } = startSetupSchema.safeParse({
      machineId: 'no-id',
      login: { method: 'password', password: secret, sudoPassword: secret, [secret.length]: secret },
    });
    expect(success).toBe(false);
    expect(error?.message).toContain('A password is one line');
    expect(JSON.stringify(error?.issues)).not.toContain(password);
  });
});
