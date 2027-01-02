import {
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { describeKeys, readGettingStarted } from '../../src/server/setup/gettingStarted';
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
import { webSocketFileIn, type WorkerSettings } from '../../src/server/settings';
import { heartbeatAddressSchema } from '../../src/shared';
import { listenForWorker } from '../../src/web/listenForWorker';
import { askWebApp } from '../../src/worker/uptime/askWebApp';
import { sendHeartbeat } from '../../src/worker/uptime/sendHeartbeat';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

/** What another process does in the moment after the web app has put its file in place. */
let afterRename: (() => void) | null = null;
vi.mock('node:fs', async (load) => {
  const fs = await load<typeof import('node:fs')>();
  const renameAndMore: typeof fs.renameSync = (from, to) => {
    fs.renameSync(from, to);
    if (String(from).endsWith('.new')) afterRename?.();
  };
  return { ...fs, renameSync: renameAndMore };
});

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
let socketFile: string;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  addMissingSchedules(database);
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SOCKET_DIRECTORY: createTemporaryDirectory(),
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
  socketFile = webSocketFileIn(settings.FLEET_SOCKET_DIRECTORY ?? '');
  answerWorker = (response) => void response.end('{"status":"ok"}');
});

/** The real way in, before a web app that answers as the test says. */
async function startWeb() {
  const stop = listenForWorker((request, response) => {
    askedOfWeb.push(`${request.method} ${request.url}`);
    answerWorker(response);
  }, socketFile);
  onTestFinished(stop);
  await vi.waitFor(() => expect(statSync(socketFile).isSocket()).toBe(true));
  return stop;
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
    await startWeb();
    await runOnSchedule();
    expect([received, askedOfWeb]).toEqual([[], []]);
    await save();
    expect(askedOfWeb).toEqual([]);
    await runOnSchedule();
    expect(received).toHaveLength(2);
    expect(askedOfWeb).toEqual(['GET /healthz']);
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
    await startWeb();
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

describe('the signal while the web app does not work', () => {
  const doesNotWork = (status: number) => `The web app is not working (HTTP ${status}), so no heartbeat was sent`;
  const noAnswer = 'The web app did not respond, so no heartbeat was sent';

  const listProblems = () =>
    readGettingStarted(database, settings)
      .filter(({ key }) => key === 'heartbeat')
      .map(({ state, problem }) => ({ state, problem }));

  async function expectNoSignal(problem: string) {
    await expect(runOnSchedule()).rejects.toThrow(problem);
    // Only the test signal of saving.
    expect(received).toHaveLength(1);
    const poll = database.select().from(integrationState).all();
    expect(poll).toMatchObject([{ integration: 'heartbeat', problem }]);
    expect(JSON.stringify(poll)).not.toContain(secretPart);
    // Not "Not working", because the ping URL is in order.
    expect(listProblems()).toEqual([{ state: 'withheld', problem }]);
  }

  it('is not sent when nobody listens, and again when somebody does', async () => {
    await save();
    await expectNoSignal(noAnswer);
    // What a web app that was killed leaves behind.
    writeFileSync(socketFile, '');
    await expectNoSignal(noAnswer);
    await startWeb();
    await vi.waitFor(() => runOnSchedule());
    expect(received).toHaveLength(2);
    expect(listProblems()).toEqual([]);
  });

  it('gives way to a newer test of the ping URL', async () => {
    await save();
    await expectNoSignal(noAnswer);
    answer = (response) => void response.writeHead(404).end();
    await new Promise((resolve) => setTimeout(resolve, 5));
    await testHeartbeat(database, settings);
    expect(listProblems()).toEqual([{ state: 'failing', problem: 'The external service responded with HTTP 404' }]);
  });

  it('is sent without the question when compose.yaml is from before the shared folder', async () => {
    await save();
    settings = { ...settings, FLEET_SOCKET_DIRECTORY: undefined };
    await runOnSchedule();
    expect(received).toHaveLength(2);
    expect(listProblems()).toEqual([]);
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

describe('the file through which the worker asks the web app', () => {
  const isAnswering = async () => (await askWebApp(socketFile, neverAborted)) === null;
  const look = () => vi.advanceTimersByTime(10_000);
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => {
      vi.useRealTimers();
      log.mockRestore();
    });
  });

  const warnings = () =>
    log.mock.calls.filter((call: unknown[]) => JSON.stringify(call).includes('was removed or replaced')).length;

  /** As another process that listens there, and can move its file over the one of the web app at any time. */
  async function prepareForeignSocket(
    say: (response: ServerResponse) => void = (response) => void response.end('{"status":"ok"}'),
  ) {
    const foreign = createServer((_request, response) => say(response));
    const elsewhere = `${socketFile}.foreign`;
    await new Promise<void>((resolve) => foreign.listen(elsewhere, resolve));
    const stop = () =>
      new Promise<void>((resolve) => {
        foreign.close(() => resolve());
        foreign.closeAllConnections();
      });
    onTestFinished(stop);
    const moveOver = () => {
      linkSync(elsewhere, `${elsewhere}.link`);
      renameSync(`${elsewhere}.link`, socketFile);
    };
    return { moveOver, stop };
  }
  const expectOwnAnswer = () =>
    vi.waitFor(async () => {
      askedOfWeb = [];
      await expect(isAnswering()).resolves.toBe(true);
      expect(askedOfWeb).toEqual(['GET /healthz']);
    });

  it('stays while it is its own, and no warning is logged', async () => {
    await startWeb();
    await vi.waitFor(() => expect(isAnswering()).resolves.toBe(true));
    const before = statSync(socketFile).ino;
    look();
    await expect(isAnswering()).resolves.toBe(true);
    expect(statSync(socketFile).ino).toBe(before);
    expect(log).not.toHaveBeenCalled();
  });

  it('is made again after somebody removed it, also while connections are held open', async () => {
    await startWeb();
    const held = [
      'GET /healthz HTTP/1.1\r\nHost: x\r\n',
      'GET /healthz HTTP/1.1\r\nHost: x\r\nContent-Length: 9\r\n\r\n',
      '',
    ].map((text) =>
      connect(socketFile)
        .on('error', () => undefined)
        .on('connect', function (this: Socket) {
          this.write(text);
        }),
    );
    onTestFinished(() => held.forEach((each) => void each.destroy()));
    await vi.waitFor(() => expect(askedOfWeb).toHaveLength(1));
    rmSync(socketFile);
    look();
    await vi.waitFor(() => expect(isAnswering()).resolves.toBe(true));
    expect(JSON.stringify(log.mock.calls)).toContain('was removed or replaced');
  });

  it.each([
    ['still listens', false],
    ['has ended and left its file', true],
  ])('is taken back from another process that %s', async (_case, hasEnded) => {
    await startWeb();
    const foreign = await prepareForeignSocket();
    foreign.moveOver();
    if (hasEnded) await foreign.stop();
    look();
    await expectOwnAnswer();
    expect(warnings()).toBe(1);
  });

  it('is taken back from a process that replaces it in the moment after it was made', async () => {
    const foreign = await prepareForeignSocket();
    afterRename = foreign.moveOver;
    onTestFinished(() => void (afterRename = null));
    await startWeb();
    // Found at once, and lost again at the first repair.
    await vi.waitFor(() => expect(warnings()).toBe(1));
    look();
    await vi.waitFor(() => expect(warnings()).toBe(3));
    afterRename = null;
    look();
    await expectOwnAnswer();
    look();
    await expectOwnAnswer();
    expect(warnings()).toBe(4);
  });

  it('is taken back from a process that says nothing', async () => {
    await startWeb();
    const foreign = await prepareForeignSocket(() => undefined);
    foreign.moveOver();
    look();
    await vi.waitFor(() => expect(warnings()).toBe(1), { timeout: 15_000 });
    await expectOwnAnswer();
  }, 30_000);

  it('is taken back from a process that answers with a switch of the protocol', async () => {
    await startWeb();
    const foreign = await prepareForeignSocket(
      (response) => void response.writeHead(101, { Connection: 'Upgrade', Upgrade: 'x' }).end(),
    );
    foreign.moveOver();
    await expect(askWebApp(socketFile, neverAborted)).resolves.toBe('The web app did not respond');
    look();
    await expectOwnAnswer();
    expect(warnings()).toBe(1);
  });

  it('stays when the web app was too busy to answer itself', async () => {
    await startWeb();
    await expectOwnAnswer();
    const before = statSync(socketFile).ino;
    look();
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_500);
    await expectOwnAnswer();
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(statSync(socketFile).ino).toBe(before);
    expect(log).not.toHaveBeenCalled();
  });

  it('does not end the web app when the file is a link to itself', async () => {
    await startWeb();
    rmSync(socketFile);
    symlinkSync(socketFile, socketFile);
    look();
    await vi.waitFor(() => expect(isAnswering()).resolves.toBe(true));
  });

  it('answers no more after it was ended, and is not made again', async () => {
    const stop = await startWeb();
    stop();
    await vi.waitFor(() => expect(isAnswering()).resolves.toBe(false));
    look();
    expect(await isAnswering()).toBe(false);
  });

  it('is made when it could not be made at the start', async () => {
    mkdirSync(socketFile);
    onTestFinished(listenForWorker((_request, response) => answerWorker(response), socketFile));
    look();
    expect(await isAnswering()).toBe(false);
    rmSync(socketFile, { recursive: true });
    look();
    await vi.waitFor(() => expect(isAnswering()).resolves.toBe(true));
    // Once, and not at every look.
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('closes a connection that never finishes its request', async () => {
    await startWeb();
    const startedAt = performance.now();
    const held = connect(socketFile);
    held.write('GET /healthz HTTP/1.1\r\n');
    await new Promise((resolve) => held.on('close', resolve).resume());
    expect(performance.now() - startedAt).toBeLessThan(12_000);
    expect(askedOfWeb).toEqual([]);
  });
});
