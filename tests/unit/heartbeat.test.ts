import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { describeKeys } from '../../src/server/setup/gettingStarted';
import { event, integrationState, setting } from '../../src/server/database/schema';
import { sendSignal } from '../../src/server/integrations/heartbeat';
import {
  readHeartbeatAccess,
  readHeartbeatAddress,
  removeHeartbeat,
  saveHeartbeat,
  testHeartbeat,
} from '../../src/server/integrations/heartbeatAccess';
import { addMissingSchedules, runScheduledTask } from '../../src/server/schedules/schedules';
import type { WorkerSettings } from '../../src/server/settings';
import { heartbeatAddressSchema } from '../../src/shared';
import { sendHeartbeat } from '../../src/worker/uptime/sendHeartbeat';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
const secretPart = 'd6e1f6a0-secret';
const neverAborted = new AbortController().signal;

let database: Database;
let settings: WorkerSettings;
let address: string;
let received: string[];
let answer: (response: ServerResponse) => void;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  addMissingSchedules(database);
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
  } as WorkerSettings;
  received = [];
  answer = (response) => void response.end('OK');
  const server = createServer((request, response) => {
    received.push(`${request.method} ${request.url}`);
    answer(response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/${secretPart}`;
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
});

const save = () => saveHeartbeat(database, settings, address, actor);
const runOnSchedule = () =>
  runScheduledTask(
    database,
    { taskKey: 'heartbeat_send', dueAt: new Date() },
    async () => sendHeartbeat(database, settings, neverAborted, []),
    neverAborted,
  );

describe('the address of the heartbeat', () => {
  it('is saved after a test signal, in a locked file and nowhere else', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => log.mockRestore());
    expect(readHeartbeatAccess(database, settings)).toMatchObject({ state: 'missing', check: null });
    expect(await save()).toEqual({ ok: true });
    expect(received).toEqual([`GET /${secretPart}`]);
    expect(readHeartbeatAddress(settings)).toEqual({ state: 'set', address });
    expect(describeKeys(readHeartbeatAccess(database, settings)).state).toBe('done');
    const directory = join(settings.FLEET_DATA_DIRECTORY, 'integrations');
    expect(readdirSync(directory)).toEqual(['heartbeat']);
    expect(statSync(join(directory, 'heartbeat')).mode & 0o777).toBe(0o600);
    const stored = JSON.stringify([
      database.select().from(setting).all(),
      database.select().from(event).all(),
      readHeartbeatAccess(database, settings),
      readFileSync(join(directory, 'heartbeat'), 'latin1'),
      log.mock.calls,
    ]);
    expect(stored).not.toContain(secretPart);
  });

  it('is not saved when the signal does not arrive or Fleet cannot lock it', async () => {
    answer = (response) => void response.writeHead(404).end();
    expect(await save()).toEqual({ ok: false, problem: 'The external service responded with HTTP 404' });
    answer = (response) => void response.end('OK (not found)');
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('does not recognize') as string });
    answer = (response) => void response.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
    expect(await save()).toMatchObject({ ok: false, problem: 'The external service responded with HTTP 302' });
    settings = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('FLEET_SECRET_KEY') as string });
    expect(readHeartbeatAddress(settings).state).toBe('missing');
  });

  it('is tested again, and removed', async () => {
    expect(await testHeartbeat(database, settings)).toMatchObject({ ok: false });
    await save();
    answer = (response) => void response.writeHead(500).end();
    expect(await testHeartbeat(database, settings)).toMatchObject({ ok: false });
    expect(describeKeys(readHeartbeatAccess(database, settings)).state).not.toBe('done');
    expect(removeHeartbeat(database, settings, actor)).toEqual({ ok: true });
    expect(readHeartbeatAccess(database, settings)).toMatchObject({ state: 'missing', check: null });
  });

  it.each([
    'ftp://example.dev/x',
    'example.dev',
    'https://user:secret-word@example.dev/x',
    `https://e.dev/${'x'.repeat(2000)}`,
  ])('refuses a wrong address without repeating it', (text) => {
    const parsed = heartbeatAddressSchema.safeParse(text);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).not.toContain('secret-word');
  });
});

describe('the signal', () => {
  it('is sent by the schedule, and a failure never repeats the address', async () => {
    await runOnSchedule();
    expect(received).toEqual([]);
    await save();
    await runOnSchedule();
    expect(received).toHaveLength(2);
    answer = (response) => void response.writeHead(503).end();
    await expect(runOnSchedule()).rejects.toThrow('The external service responded with HTTP 503');
    const poll = database.select().from(integrationState).all();
    expect(poll).toMatchObject([{ integration: 'heartbeat', problem: 'The external service responded with HTTP 503' }]);
    expect(JSON.stringify(poll)).not.toContain(secretPart);
    expect(describeKeys(readHeartbeatAccess(database, settings))).toMatchObject({
      state: 'failing',
      problem: 'The external service responded with HTTP 503',
    });
  });

  it('counts when it arrives after a test that failed', async () => {
    await save();
    answer = (response) => void response.writeHead(500).end();
    await testHeartbeat(database, settings);
    expect(describeKeys(readHeartbeatAccess(database, settings)).state).toBe('failing');
    answer = (response) => void response.end('OK');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await runOnSchedule();
    expect(describeKeys(readHeartbeatAccess(database, settings)).state).toBe('done');
  });

  it('names a refused connection without the address', async () => {
    const problem = await sendSignal(`http://127.0.0.1:1/${secretPart}`);
    expect(problem).not.toBeNull();
    expect(problem).not.toContain(secretPart);
  });

  it('does not wait for the end of a long answer', async () => {
    answer = (response) => void response.write('x'.repeat(5000));
    expect(await sendSignal(address)).toBeNull();
  });
});
