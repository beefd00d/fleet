import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, integrationState, setting } from '../../src/server/database/schema';
import { sendSignal } from '../../src/server/integrations/heartbeat';
import {
  isHeartbeatReady,
  readHeartbeatAccess,
  readHeartbeatAddress,
  removeHeartbeat,
  saveHeartbeat,
  testHeartbeat,
} from '../../src/server/integrations/heartbeatAccess';
import { addMissingSchedules, runScheduledTask } from '../../src/server/schedules/schedules';
import { webSocketFileIn, type WorkerSettings } from '../../src/server/settings';
import { heartbeatAddressSchema } from '../../src/shared';
import { listenForWorker } from '../../src/web/listenForWorker';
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
/** Stands in for the web app. */
let answerWorker: (response: ServerResponse) => void;
let askedOfWeb: string[];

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
  askedOfWeb = [];
  answerWorker = (response) => void response.end('{"status":"ok"}');
});

/** The real way in, before a web app that answers as the test says. */
async function startWeb() {
  const socketFile = webSocketFileIn(settings.FLEET_DATA_DIRECTORY);
  listenForWorker((request, response) => {
    askedOfWeb.push(`${request.method} ${request.url}`);
    answerWorker(response);
  }, socketFile);
  await vi.waitFor(() => expect(statSync(socketFile).isSocket()).toBe(true));
}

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
    expect(isHeartbeatReady(database, settings)).toBe(true);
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
    expect(await save()).toEqual({ ok: false, problem: 'The outside service answered with HTTP 404' });
    answer = (response) => void response.end('OK (not found)');
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('does not know') as string });
    answer = (response) => void response.writeHead(302, { location: 'http://127.0.0.1:1/' }).end();
    expect(await save()).toMatchObject({ ok: false, problem: 'The outside service answered with HTTP 302' });
    settings = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('FLEET_SECRET_KEY') as string });
    expect(readHeartbeatAddress(settings).state).toBe('missing');
  });

  it('is tested again, and removed', async () => {
    expect(await testHeartbeat(database, settings)).toMatchObject({ ok: false });
    await save();
    answer = (response) => void response.writeHead(500).end();
    expect(await testHeartbeat(database, settings)).toMatchObject({ ok: false });
    expect(isHeartbeatReady(database, settings)).toBe(false);
    expect(removeHeartbeat(database, settings, actor)).toEqual({ ok: true });
    expect(readHeartbeatAccess(database, settings)).toMatchObject({ state: 'missing', check: null, problem: null });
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
    await startWeb();
    await runOnSchedule();
    expect([received, askedOfWeb]).toEqual([[], []]);
    await save();
    expect(askedOfWeb).toEqual([]);
    await runOnSchedule();
    expect(received).toHaveLength(2);
    expect(askedOfWeb).toEqual(['GET /healthz']);
    answer = (response) => void response.writeHead(503).end();
    await expect(runOnSchedule()).rejects.toThrow('The outside service answered with HTTP 503');
    const poll = database.select().from(integrationState).all();
    expect(poll).toMatchObject([{ integration: 'heartbeat', problem: 'The outside service answered with HTTP 503' }]);
    expect(JSON.stringify(poll)).not.toContain(secretPart);
    expect(readHeartbeatAccess(database, settings).problem).toContain('503');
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

describe('the signal while the web app does not work', () => {
  const doesNotWork = (status: number) =>
    `The web app does not work (it answered with HTTP ${status}), so no heartbeat was sent`;
  const noAnswer = 'The web app did not answer, so no heartbeat was sent';

  async function expectNoSignal(problem: string) {
    await expect(runOnSchedule()).rejects.toThrow(problem);
    // Only the test signal of saving.
    expect(received).toHaveLength(1);
    const poll = database.select().from(integrationState).all();
    expect(poll).toMatchObject([{ integration: 'heartbeat', problem }]);
    expect(JSON.stringify(poll)).not.toContain(secretPart);
    expect(readHeartbeatAccess(database, settings).problem).toBe(problem);
  }

  it('is not sent when nobody listens, and again when somebody does', async () => {
    await save();
    await expectNoSignal(noAnswer);
    // What a web app that was killed leaves behind.
    writeFileSync(webSocketFileIn(settings.FLEET_DATA_DIRECTORY), '');
    await expectNoSignal(noAnswer);
    await startWeb();
    await vi.waitFor(() => runOnSchedule());
    expect(received).toHaveLength(2);
    expect(readHeartbeatAccess(database, settings).problem).toBeNull();
  });

  it.each([
    ['somebody removed the file', () => undefined],
    ['it could not be made', (socketFile: string) => mkdirSync(socketFile)],
  ])('is sent again within a minute after %s', async (_case, block) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => {
      vi.useRealTimers();
      log.mockRestore();
    });
    await save();
    const socketFile = webSocketFileIn(settings.FLEET_DATA_DIRECTORY);
    block(socketFile);
    listenForWorker((_request, response) => answerWorker(response), socketFile);
    await vi.waitFor(() => expect(existsSync(socketFile)).toBe(true));
    rmSync(socketFile, { recursive: true });
    await expectNoSignal(noAnswer);
    vi.advanceTimersByTime(60_000);
    await vi.waitFor(() => expect(statSync(socketFile).isSocket()).toBe(true));
    await runOnSchedule();
    expect(received).toHaveLength(2);
  });

  it.each([
    ['HTTP 503', 503, '{"status":"failed"}'],
    ['HTTP 500', 500, '{"status":"ok"}'],
    ['a redirect', 302, '{"status":"ok"}'],
    ['a page', 200, '<!doctype html><title>Fleet</title>'],
    ['another status', 200, '{"status":"failed"}'],
    ['JSON without a status', 200, 'null'],
    ['nothing', 200, ''],
  ])('is not sent after an answer with %s', async (_case, status, text) => {
    await startWeb();
    await save();
    answerWorker = (response) => void response.writeHead(status).end(text);
    await expectNoSignal(doesNotWork(status));
  });

  it('does not wait for the end of a long answer', async () => {
    await startWeb();
    await save();
    answerWorker = (response) => void response.write('x'.repeat(5000));
    await expectNoSignal(doesNotWork(200));
  });

  it('is not sent when the connection breaks in the middle of the answer', async () => {
    await startWeb();
    await save();
    answerWorker = (response) => {
      response.writeHead(200, { 'content-length': '15' }).write('{"status"');
      setTimeout(() => response.destroy(), 50);
    };
    await expectNoSignal(noAnswer);
  });

  it.each([
    ['says nothing', () => undefined],
    ['starts an answer and never ends it', (response: ServerResponse) => void response.write('{"status":"ok"}')],
  ])('waits 5 seconds and no longer for a web app that %s', async (_case, hang) => {
    await startWeb();
    await save();
    answerWorker = hang;
    const startedAt = performance.now();
    await expectNoSignal(noAnswer);
    const waited = performance.now() - startedAt;
    expect(waited).toBeGreaterThan(4_500);
    expect(waited).toBeLessThan(8_000);
    expect(askedOfWeb).toHaveLength(1);
  });
});
