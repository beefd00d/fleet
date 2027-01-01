import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import type { ServerResponse } from 'node:http';
import { join } from 'node:path';
import { eq, ne } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  integrationState,
  notification,
  schedule,
  scheduleRun,
  taskRequest,
} from '../../src/server/database/schema';
import { notify } from '../../src/server/notifications/notify';
import { listMessages, takeMessage } from '../../src/server/notifications/outbox';
import { sendMessage, type Message } from '../../src/server/notifications/sendMessage';
import {
  readTargetAccess,
  readTargetState,
  removeTarget,
  saveTarget,
  testTarget,
} from '../../src/server/notifications/targets';
import { addMissingSchedules, findDueTasks } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { notificationAddressSchemas, type CheckDifference, type NotificationTarget } from '../../src/shared';
import { runDueTasks, type RunningTasks } from '../../src/worker/scheduledTasks';
import { sendNotifications } from '../../src/worker/sendNotifications';
import { sendDailySummary } from '../../src/worker/tasks/sendDailySummary';
import { answerWith, exampleDiscordAddress, exampleDiscordPath, neverAnswer, startReceiver } from '../receiver';
import { expectReadableEntries } from '../readableEntries';
import type { Receiver } from '../receiver';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

vi.mock(import('../../src/server/formatMoment'), () => ({ formatMoment: (moment: Date) => moment.toISOString() }));

const actor = 'owner@example.dev';
const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const { signal } = new AbortController();
const secretPath = '/hook/secret-part-of-the-address';

let database: Database;
let settings: WorkerSettings;
let receiver: Receiver;
let machineId: string;
let log: { mock: { calls: unknown[][] }; mockRestore: () => void };

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  addMissingSchedules(database);
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active', manageLevel: 'manage' }).id;
  receiver = await startReceiver();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_DISCORD_ADDRESS: receiver.address,
    NODE_ENV: 'test',
  });
  log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  onTestFinished(async () => {
    log.mockRestore();
    vi.useRealTimers();
    await receiver.stop();
  });
});

const targets = (): Record<NotificationTarget['format'], NotificationTarget> => ({
  webhook: { format: 'webhook', address: receiver.address + secretPath },
  ntfy: { format: 'ntfy', address: `${receiver.address}/example-topic` },
  discord: { format: 'discord', address: exampleDiscordAddress },
});

/** Saves the addresses, and forgets the test messages that this sends. */
async function useTargets(...formats: NotificationTarget['format'][]) {
  for (const format of formats)
    expect(await saveTarget(database, settings, targets()[format], actor)).toEqual({ ok: true });
  receiver.received.length = 0;
}

let messageCount = 0;
const addFinding = (values: Partial<Parameters<typeof notify>[1]> = {}) => {
  messageCount += 1;
  return notify(database, {
    dedupeKey: `finding ${messageCount}`,
    kind: 'finding',
    severity: 'critical',
    machineId,
    title: `Finding ${messageCount}`,
    body: 'UFW is off',
    ...values,
  });
};

const send = () => sendNotifications(database, settings, signal, []);
const rows = () => database.select().from(notification).all();
/** Moves only the clock, so that the sockets still work. */
const passTime = (milliseconds: number) => vi.useFakeTimers({ now: Date.now() + milliseconds, toFake: ['Date'] });

describe('the addresses', () => {
  it('are saved in a locked file after a test message, and are nowhere else', async () => {
    await saveTarget(database, settings, targets().webhook, actor);
    await saveTarget(database, settings, targets().ntfy, actor);
    await saveTarget(database, settings, targets().discord, actor);
    expect(receiver.received.map(({ path }) => path)).toEqual([secretPath, '/', `${exampleDiscordPath}?wait=true`]);
    addFinding();
    receiver.answer = answerWith(500);
    await expect(send()).rejects.toThrow('Webhook: The server answered with HTTP 500');
    await testTarget(database, settings, 'discord');

    const directory = join(settings.FLEET_DATA_DIRECTORY, 'integrations');
    expect(readdirSync(directory)).toEqual(['notifications']);
    expect(statSync(join(directory, 'notifications')).mode & 0o777).toBe(0o600);
    const files = readdirSync(settings.FLEET_DATA_DIRECTORY, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'latin1'));
    const everything = [...files, JSON.stringify([log.mock.calls, readTargetAccess(database, settings)])].join('\n');
    expect(everything).toContain('HTTP 500');
    for (const secret of ['secret-part', 'example-topic', 'example-Token_1', receiver.address]) {
      expect(everything).not.toContain(secret);
    }
  });

  it('are not saved when the test message does not arrive', async () => {
    receiver.answer = answerWith(404);
    expect(await saveTarget(database, settings, targets().webhook, actor)).toEqual({
      ok: false,
      problem: 'The server answered with HTTP 404',
    });
    const keyless = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await saveTarget(database, keyless, targets().webhook, actor)).toMatchObject({ ok: false });
    expect(readTargetAccess(database, settings).map(({ state }) => state)).toEqual(['missing', 'missing', 'missing']);
  });

  it('are removed one by one, and say when nobody can open them', async () => {
    await useTargets('webhook', 'discord');
    const states = (use = settings) => readTargetAccess(database, use).map(({ state }) => state);
    expect(states()).toEqual(['set', 'missing', 'set']);
    const otherKey = { ...settings, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(states(otherKey)).toEqual(['unreadable', 'unreadable', 'unreadable']);
    await expect(sendNotifications(database, otherKey, signal, [])).rejects.toThrow('cannot be opened');
    removeTarget(database, settings, 'webhook', actor);
    expect(states()).toEqual(['missing', 'missing', 'set']);
    removeTarget(database, settings, 'discord', actor);
    expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'integrations'))).toEqual([]);
  });

  it.each([
    ['webhook', 'ftp://example.dev/x'],
    ['webhook', 'https://alex:secret@example.dev/x'],
    ['ntfy', 'https://ntfy.sh/?auth=x'],
    ['ntfy', 'https://ntfy.sh/topic?auth=x'],
    ['ntfy', 'https://ntfy.sh/two words'],
    ['discord', 'https://example.dev/api/webhooks/1/token'],
    ['discord', 'https://discord.com.example.dev/api/webhooks/1/token'],
    ['discord', 'http://discord.com/api/webhooks/1/token'],
  ] as const)('refuse for %s: %s', (format, address) => {
    const result = notificationAddressSchemas[format].safeParse(address);
    expect(result.success).toBe(false);
    expect(result.error?.message).not.toContain(address);
  });
});

describe('the three formats', () => {
  it('have the same message', async () => {
    await useTargets('webhook', 'ntfy', 'discord');
    addFinding({ title: 'The firewall of atlas is off' });
    await send();
    const contents = new Map(receiver.received.map(({ path, content }) => [path, content]));
    expect(contents.get(secretPath)).toMatchObject({
      id: rows()[0]?.id,
      kind: 'finding',
      severity: 'critical',
      machine: 'atlas',
      title: 'The firewall of atlas is off',
      body: 'UFW is off',
    });
    expect(contents.get('/')).toEqual({
      topic: 'example-topic',
      title: 'The firewall of atlas is off',
      message: 'UFW is off',
      priority: 5,
    });
    expect(contents.get(`${exampleDiscordPath}?wait=true`)).toMatchObject({
      embeds: [{ title: 'The firewall of atlas is off', description: 'UFW is off' }],
      allowed_mentions: { parse: [] },
    });
    expect(rows()).toMatchObject([{ attempts: 0, lastError: null, sentAt: expect.any(Date) as Date }]);
  });

  it('let nothing from a machine mention, link or format in Discord', async () => {
    await useTargets('discord');
    const hostile = '@everyone <@123> <#1> [here](https://example.dev) **bold** `code` ||x|| # y \u202Eevil\u0007';
    addFinding({ title: hostile, body: `The user ${hostile} can log in` });
    await send();
    const [embed] = (receiver.received[0]?.content.embeds ?? []) as { title: string; description: string }[];
    for (const text of [embed?.title ?? '', embed?.description ?? '']) {
      expect(text).toContain(String.raw`\@everyone \<\@123\> \<\#1\> \[here\](https:\//example.dev) \*\*bold\*\*`);
      expect(text).not.toMatch(/(?<!\\)[@<>*_`|[\]#]/);
      expect(text).not.toMatch(/https:\/\/|[\p{C}]/u);
    }
    // Discord also gets no plain text, in which a mention would count.
    expect(receiver.received[0]?.content).not.toHaveProperty('content');
  });

  it('stay within the limits of the services with the longest text', async () => {
    await useTargets('ntfy', 'discord');
    addFinding({ title: '@'.repeat(5000), body: '🚨*'.repeat(5000) });
    await send();
    const ntfy = receiver.received.find(({ path }) => path === '/')?.content;
    expect(Buffer.byteLength(ntfy?.message as string)).toBeLessThanOrEqual(4096);
    expect(ntfy?.message).not.toContain('\uFFFD');
    const discord = receiver.received.find(({ path }) => path !== '/')?.content;
    const [embed] = (discord?.embeds ?? []) as { title: string; description: string }[];
    expect(embed?.description.length).toBeLessThanOrEqual(4096);
    expect(embed?.title.length).toBeLessThanOrEqual(256);
  });
});

describe('a message that cannot be sent', () => {
  it('is tried again after a growing pause, and is sent once', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    addFinding();
    const pauses: number[] = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      await expect(send()).rejects.toThrow('HTTP 500');
      const next = rows()[0]?.nextAttemptAt.getTime() ?? 0;
      pauses.push(Math.round((next - Date.now()) / minute));
      // Not a moment earlier.
      const count = receiver.received.length;
      await expect(send()).rejects.toThrow('HTTP 500');
      expect(receiver.received).toHaveLength(count);
      passTime(next - Date.now() + 1);
    }
    expect(pauses).toEqual([1, 2, 4, 8, 15, 15, 15]);
    receiver.answer = answerWith(204);
    receiver.received.length = 0;
    await send();
    await send();
    expect(receiver.received).toHaveLength(1);
    expect(rows()).toMatchObject([{ attempts: 7, lastError: null }]);
    expect(readTargetState(database, 'webhook')).toMatchObject({ problem: null, failures: 0, retryAt: null });
  });

  it('is not sent again where it arrived already', async () => {
    await useTargets('webhook', 'ntfy');
    receiver.answer = (response) => answerWith(receiver.received.at(-1)?.path === secretPath ? 503 : 200)(response);
    addFinding();
    await expect(send()).rejects.toThrow('Webhook');
    passTime(2 * minute);
    receiver.answer = answerWith(200);
    await send();
    const paths = receiver.received.map(({ path }) => path).sort();
    expect(paths).toEqual(['/', secretPath, secretPath]);
    expect(rows()[0]).toMatchObject({ lastError: null, sentAt: expect.any(Date) as Date });
  });

  it('does not follow a redirect', async () => {
    const other = await startReceiver();
    onTestFinished(() => other.stop());
    await useTargets('webhook');
    receiver.answer = answerWith(307, { Location: `${other.address}/elsewhere` });
    addFinding();
    await expect(send()).rejects.toThrow('redirect (HTTP 307)');
    expect(other.received).toEqual([]);
    expect(rows()[0]?.lastError).not.toContain(other.address);
  });

  it('waits as long as the target asks', async () => {
    await useTargets('discord');
    receiver.answer = answerWith(429, { 'Retry-After': '1800' });
    addFinding();
    await expect(send()).rejects.toThrow('HTTP 429');
    expect(((rows()[0]?.nextAttemptAt.getTime() ?? 0) - Date.now()) / minute).toBeCloseTo(30, 0);
  });

  it('lets another one pass that the target takes', async () => {
    await useTargets('webhook');
    addFinding({ title: 'refused' });
    receiver.answer = (response) =>
      answerWith(receiver.received.at(-1)?.content.title === 'refused' ? 400 : 200)(response);
    await expect(send()).rejects.toThrow('HTTP 400');
    addFinding({ title: 'fine' });
    passTime(2 * minute);
    await expect(send()).rejects.toThrow('HTTP 400');
    expect(receiver.received.map(({ content }) => content.title)).toEqual(['refused', 'fine', 'refused']);
  });

  it('holds up no other one when it is refused again and again', async () => {
    await useTargets('webhook');
    addFinding({ title: 'refused' });
    receiver.answer = (response) =>
      answerWith(receiver.received.at(-1)?.content.title === 'refused' ? 400 : 200)(response);
    for (let count = 0; count < 6; count += 1) {
      await expect(send()).rejects.toThrow('HTTP 400');
      passTime(16 * minute);
    }
    await expect(send()).rejects.toThrow('HTTP 400');
    receiver.received.length = 0;
    addFinding({ title: 'fine' });
    await send();
    expect(receiver.received.map(({ content }) => content.title)).toEqual(['fine']);
  });

  describe.each([500, 403, 404])('on which the target fails with %i', (status) => {
    /** Runs once a minute, as the schedule does, and gives what arrived. */
    const sendFor = async (minutes: number, isBad: (title: unknown) => boolean) => {
      const arrived: unknown[] = [];
      receiver.answer = (response) => {
        const title = receiver.received.at(-1)?.content.title;
        if (!isBad(title)) arrived.push(title);
        answerWith(isBad(title) ? status : 200)(response);
      };
      for (let passed = 0; passed < minutes; passed += 1) {
        await send().catch(() => undefined);
        passTime(minute);
      }
      return arrived;
    };

    it('holds up the others only until one of them has arrived', async () => {
      await useTargets('webhook');
      for (const title of ['bad', 'Shop is down', 'Shop works again']) {
        addFinding({ title });
        passTime(second);
      }
      expect(await sendFor(5, (title) => title === 'bad')).toEqual(['Shop is down', 'Shop works again']);
      addFinding({ title: 'Blog is down' });
      expect(await sendFor(1, (title) => title === 'bad')).toEqual(['Blog is down']);
      // It is still tried, and arrives when the target takes it.
      expect(await sendFor(20, () => false)).toEqual(['bad']);
    });

    it('does not hide a good one behind two bad ones', async () => {
      await useTargets('webhook');
      for (const title of ['bad 1', 'bad 2', 'bad 3', 'Shop is down']) {
        addFinding({ title });
        passTime(second);
      }
      expect(await sendFor(60, (title) => String(title).startsWith('bad'))).toEqual(['Shop is down']);
      expect(listMessages(database).filter(({ state }) => state === 'waiting')).toHaveLength(3);
    });
  });

  it('does not hold up a good one for hours behind 20 bad ones', async () => {
    await useTargets('webhook');
    for (let count = 0; count < 20; count += 1) {
      addFinding({ title: 'bad' });
      passTime(second);
    }
    addFinding({ title: 'Shop is down' });
    receiver.answer = (response) => answerWith(receiver.received.at(-1)?.content.title === 'bad' ? 500 : 200)(response);
    let minutes = 0;
    while (!receiver.received.some(({ content }) => content.title === 'Shop is down')) {
      await send().catch(() => undefined);
      passTime(minute);
      minutes += 1;
      expect(minutes).toBeLessThan(45);
    }
    // The others stay in the outbox, and hold up nothing any more.
    addFinding({ title: 'Blog is down' });
    await send().catch(() => undefined);
    expect(receiver.received.filter(({ content }) => content.title === 'Blog is down')).toHaveLength(1);
  });

  it('comes right after the other one when the target came back between the two', async () => {
    await useTargets('webhook');
    addFinding({ title: 'is down' });
    passTime(second);
    addFinding({ title: 'works again' });
    receiver.answer = (response) => answerWith(receiver.received.length <= 3 ? 500 : 200)(response);
    for (let count = 0; count < 3; count += 1) {
      await send().catch(() => undefined);
      passTime(5 * minute);
    }
    expect(receiver.received.slice(3).map(({ content }) => content.title)).toEqual(['works again', 'is down']);
    expect(listMessages(database).map(({ state }) => state)).toEqual(['sent', 'sent']);
  });

  it('keeps the order when the target failed on all of them for hours', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    const titles = ['is down', 'works again', 'another is down'];
    for (const title of titles) {
      addFinding({ title });
      passTime(second);
    }
    for (let count = 0; count < 12; count += 1) {
      await expect(send()).rejects.toThrow('HTTP 500');
      passTime(16 * minute);
    }
    receiver.answer = answerWith(200);
    receiver.received.length = 0;
    await send();
    expect(receiver.received.map(({ content }) => content.title)).toEqual(titles);
  });

  it('goes before a later one when the target was away', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(503);
    addFinding({ title: 'is down' });
    await expect(send()).rejects.toThrow('HTTP 503');
    passTime(2 * minute);
    addFinding({ title: 'works again' });
    await expect(send()).rejects.toThrow('HTTP 503');
    passTime(20 * minute);
    receiver.answer = answerWith(200);
    receiver.received.length = 0;
    await send();
    expect(receiver.received.map(({ content }) => content.title)).toEqual(['is down', 'works again']);
  });

  it('is given up after a day', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    addFinding();
    await expect(send()).rejects.toThrow('HTTP 500');
    passTime(25 * hour);
    receiver.answer = answerWith(200);
    receiver.received.length = 0;
    // The target still counts as broken, because nothing has arrived there since.
    await expect(send()).rejects.toThrow('HTTP 500');
    expect(receiver.received).toEqual([]);
    expect(listMessages(database)).toMatchObject([{ state: 'given_up' }]);
  });

  it('is tried again when nobody listens at the address, also after the port was open for the test', async () => {
    await useTargets('webhook');
    await receiver.stop();
    addFinding();
    await expect(send()).rejects.toThrow('refuses the connection');
    expect(rows()).toMatchObject([{ attempts: 1, sentAt: null }]);
    receiver = await startReceiver();
  });
});

describe('a message that can have arrived', () => {
  it('is not sent again when only a proxy gave up waiting', async () => {
    await useTargets('ntfy');
    receiver.answer = answerWith(504);
    addFinding();
    await expect(send()).rejects.toThrow('HTTP 504');
    passTime(2 * minute);
    receiver.answer = answerWith(200);
    // The target keeps its problem until something arrives there.
    await expect(send()).rejects.toThrow('HTTP 504');
    expect(receiver.received).toHaveLength(1);
    expect(listMessages(database)).toMatchObject([{ state: 'unknown' }]);
  });

  it.each([
    ['the connection breaks', (response: ServerResponse) => void response.socket?.destroy()],
    ['the target hangs', neverAnswer],
  ])(
    'is not sent again when %s, and holds up no other target',
    async (_case, fail) => {
      await useTargets('webhook', 'ntfy');
      let ntfyAnsweredAt = Infinity;
      receiver.answer = (response) => {
        if (receiver.received.at(-1)?.path === secretPath) {
          fail(response);
        } else {
          ntfyAnsweredAt = performance.now();
          answerWith(200)(response);
        }
      };
      addFinding();
      const startedAt = performance.now();
      await expect(send()).rejects.toThrow(/^Webhook: .* does not know whether the message arrived$/);
      expect(ntfyAnsweredAt - startedAt).toBeLessThan(2000);
      receiver.answer = answerWith(200);
      passTime(2 * minute);
      // Nothing waits, and the last that Fleet knows of the target is the problem.
      await expect(send()).rejects.toThrow('Webhook');
      expect(receiver.received).toHaveLength(2);
      expect(listMessages(database)).toMatchObject([{ state: 'unknown' }]);
      addFinding();
      await send();
      expect(receiver.received).toHaveLength(4);
    },
    20_000,
  );

  it('is not sent again when the worker was killed in the middle', async () => {
    await useTargets('webhook');
    addFinding();
    addFinding({ title: 'after it' });
    // What a killed worker leaves.
    takeMessage(database, 'webhook');
    await send();
    expect(receiver.received.map(({ content }) => content.title)).toEqual(['after it']);
    expect(
      listMessages(database)
        .map(({ state }) => state)
        .sort(),
    ).toEqual(['sent', 'unknown']);
  });

  it('is given up after a day, also when one address has it and another one was removed since', async () => {
    await useTargets('webhook', 'ntfy');
    addFinding();
    takeMessage(database, 'webhook');
    passTime(25 * hour);
    await send();
    expect(receiver.received).toEqual([]);
    expect(listMessages(database)).toMatchObject([{ state: 'given_up' }]);
    expect(rows()).toMatchObject([
      { deliveries: null, lastError: expect.stringContaining('Fleet was stopped') as string },
    ]);
    removeTarget(database, settings, 'ntfy', actor);
    await send();
    expect(listMessages(database)).toMatchObject([{ state: 'given_up' }]);
  });

  it('gets some seconds for its answer when the worker stops', async () => {
    await useTargets('webhook');
    addFinding();
    addFinding();
    const stopping = new AbortController();
    receiver.answer = (response) => {
      stopping.abort();
      setTimeout(() => answerWith(200)(response), 300);
    };
    await sendNotifications(database, settings, stopping.signal, []);
    expect(rows().map(({ sentAt }) => Boolean(sentAt))).toEqual([true, false]);
    expect(receiver.received).toHaveLength(1);
  });
});

it('knows that nothing was sent when the connection never opens or has no encryption', async () => {
  const message: Message = {
    id: '1',
    kind: 'test',
    severity: null,
    machineName: null,
    title: 'x',
    body: 'y',
    createdAt: new Date(),
  };
  const plain = createServer((socket) => socket.end('no encryption here'));
  await new Promise<void>((resolve) => plain.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void plain.close());
  const { port } = plain.address() as { port: number };
  const options = { discordAddress: receiver.address };
  const sendTo = (address: string) => sendMessage({ format: 'webhook', address }, message, options);
  expect(await sendTo(`https://127.0.0.1:${port}/secret`)).toMatchObject({ status: 'failed' });
  const unknownName = await sendTo('https://there-is-no-such-name.invalid/secret');
  expect(unknownName).toMatchObject({ status: 'failed', problem: expect.stringContaining('DNS') as string });
});

describe('a change of the address while messages are sent', () => {
  it('holds from the next message', async () => {
    await useTargets('webhook');
    addFinding();
    addFinding();
    receiver.answer = (response) => {
      removeTarget(database, settings, 'webhook', actor);
      answerWith(200)(response);
    };
    await send();
    expect(receiver.received).toHaveLength(1);
    expect(rows().filter(({ sentAt }) => sentAt)).toHaveLength(1);
  });

  it('does not give the new address the failure of the old one', async () => {
    await useTargets('webhook');
    addFinding();
    const { address } = targets().webhook;
    receiver.answer = (response) => {
      receiver.answer = answerWith(200);
      void saveTarget(database, settings, { format: 'webhook', address: `${address}-new` }, actor).then(() =>
        answerWith(500)(response),
      );
    };
    await send();
    expect(receiver.received.map(({ path, content }) => [path, content.kind])).toEqual([
      [secretPath, 'finding'],
      [`${secretPath}-new`, 'test'],
      [`${secretPath}-new`, 'finding'],
    ]);
    expect(readTargetState(database, 'webhook')).toMatchObject({ problem: null, failures: 0 });
  });
});

it('ends a run only when every target has ended, also when the database fails for one', async () => {
  await useTargets('webhook', 'ntfy');
  addFinding();
  let hasWebhookAnswered = false;
  receiver.answer = (response) => {
    if (receiver.received.at(-1)?.path !== secretPath) {
      answerWith(200)(response);
      return;
    }
    setTimeout(() => {
      hasWebhookAnswered = true;
      answerWith(500)(response);
    }, 300);
  };
  const transact = database.transaction.bind(database);
  const broken = vi.spyOn(database, 'transaction').mockImplementation((...values) => {
    const isNtfySaved = receiver.received.length === 2 && !hasWebhookAnswered;
    if (isNtfySaved) throw new Error('database is locked');
    return transact(...values);
  });
  await expect(send()).rejects.toThrow('database is locked');
  expect(hasWebhookAnswered).toBe(true);
  broken.mockRestore();
  receiver.received.length = 0;
  receiver.answer = answerWith(200);
  passTime(2 * minute);
  await send();
  expect(receiver.received.map(({ path }) => path)).toEqual([secretPath]);
});

describe('the outbox', () => {
  it('starts a run at once for a critical finding, and not for a warning', () => {
    addFinding({ severity: 'warning' });
    expect(database.select().from(taskRequest).all()).toEqual([]);
    addFinding();
    addFinding();
    expect(findDueTasks(database).map(({ taskKey }) => taskKey)).toEqual(['notifications_send']);
  });

  it('starts none while sending is switched off', () => {
    database.update(schedule).set({ enabled: false }).where(eq(schedule.taskKey, 'notifications_send')).run();
    addFinding();
    expect(findDueTasks(database)).toEqual([]);
  });

  it('is emptied by the worker, which logs a problem only once', async () => {
    // Other tasks can become due in the minutes that pass, such as the first check of the machine, whose time depends on its ID.
    database.update(schedule).set({ enabled: false }).where(ne(schedule.taskKey, 'notifications_send')).run();
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    const run = async () => {
      const besideLoop: RunningTasks = new Map();
      await runDueTasks(database, settings, { signal, besideLoop });
      await Promise.all(besideLoop.values());
    };
    addFinding();
    await run();
    passTime(2 * minute);
    await run();
    expect(receiver.received).toHaveLength(2);
    expect(log.mock.calls.filter(([line]) => String(line).includes('HTTP 500'))).toHaveLength(1);
    expect(database.select().from(integrationState).get()).toMatchObject({
      integration: 'notifications',
      problem: 'Webhook: The server answered with HTTP 500',
    });
    expect(database.select().from(scheduleRun).all()).toEqual([]);
  });
});

describe('the daily summary', () => {
  const now = Date.now();
  const difference = (values: Partial<CheckDifference>): CheckDifference => ({
    id: 'user:sam',
    severity: 'warning',
    expected: null,
    actual: null,
    firstSeenAt: new Date(now - 2 * hour).toISOString(),
    meaning: 'Something differs.',
    ...values,
  });
  const addResult = (values: Partial<typeof checkResult.$inferInsert>) =>
    database
      .insert(checkResult)
      .values({
        machineId,
        checkKey: 'accounts_logins',
        status: 'changed',
        severity: 'critical',
        firstSeenAt: new Date(now - 48 * hour),
        checkedAt: new Date(now),
        ...values,
      })
      .run();
  const summarize = async () => {
    const outcome = await sendDailySummary(database, settings, signal, []);
    await send();
    return { outcome, contents: receiver.received.map(({ content }) => content) };
  };

  it('has what is open, the worst first, and not what was sent alone in the last day', async () => {
    await useTargets('webhook');
    addResult({
      differences: [
        difference({ severity: 'critical', meaning: 'New since today.' }),
        difference({
          severity: 'critical',
          meaning: 'A new user can log in.',
          actual: 'sam\nCRITICAL: made up',
          firstSeenAt: new Date(now - 30 * hour).toISOString(),
        }),
      ],
    });
    addResult({ checkKey: 'tailscale_ssh', severity: 'warning', differences: [difference({})] });
    addResult({ checkKey: 'hostname', status: 'ok' });
    addResult({
      checkKey: 'services_clock',
      status: 'unknown',
      severity: 'warning',
      unknownSince: new Date(now - 25 * hour),
      lastKnownStatus: 'changed',
      lastKnownSeverity: 'warning',
    });
    addFinding({ severity: 'warning', title: 'Traffic of atlas is at 80%' });
    const { contents } = await summarize();
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({
      kind: 'daily_summary',
      title: 'Fleet, daily summary: 1 critical, 4 warnings',
      body: [
        'CRITICAL: atlas, Accounts: A new user can log in. Found: sam CRITICAL: made up',
        'atlas, Tailscale: Something differs.',
        'atlas, Services: not as it should be: The clock is right',
        'atlas: 1 check has not worked for more than 24 hours',
        'Traffic of atlas is at 80%',
      ].join('\n'),
    });
    expect(rows().every(({ sentAt }) => sentAt !== null)).toBe(true);
    expectReadableEntries(database, [/^Fleet, daily summary/]);
  });

  it('is not sent when there is nothing to say, or nowhere to send it', async () => {
    addResult({ checkKey: 'hostname', severity: 'warning' });
    expect(await sendDailySummary(database, settings, signal, [])).toEqual({
      skipped: 'No address for notifications is set',
    });
    await useTargets('webhook');
    database.delete(checkResult).run();
    expect((await summarize()).outcome).toEqual({ skipped: 'There was nothing to report' });
    expect(rows()).toEqual([]);
  });

  it('names a critical message that may not have arrived', async () => {
    await useTargets('webhook');
    receiver.answer = (response) => void response.socket?.destroy();
    addFinding({ title: 'SSH of atlas is public' });
    await expect(send()).rejects.toThrow();
    receiver.answer = answerWith(200);
    passTime(2 * minute);
    receiver.received.length = 0;
    expect((await summarize()).contents).toMatchObject([
      { body: 'CRITICAL: This message may not have arrived: SSH of atlas is public' },
    ]);
  });

  it('takes a warning again when its summary was given up, and one that had no room', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    for (let index = 0; index < 40; index += 1)
      addFinding({ severity: 'warning', title: `${index} ${'x'.repeat(90)}` });
    await expect(summarize()).rejects.toThrow('HTTP 500');
    const waiting = () => rows().filter(({ severity, sentAt }) => severity === 'warning' && !sentAt).length;
    const withoutRoom = waiting();
    expect(withoutRoom).toBeGreaterThan(10);
    receiver.answer = answerWith(200);
    receiver.received.length = 0;
    passTime(25 * hour);
    expect((await summarize()).contents).toMatchObject([{ title: 'Fleet, daily summary: 40 warnings' }]);
    expect(waiting()).toBe(withoutRoom);
    await summarize();
    await summarize();
    expect(waiting()).toBe(0);
    expect((await summarize()).outcome).toEqual({ skipped: 'There was nothing to report' });
  });

  it('counts the day of a critical finding from its message, and has it once', async () => {
    await useTargets('webhook');
    receiver.answer = answerWith(500);
    addFinding();
    const firstSeenAt = rows()[0]?.createdAt ?? new Date();
    addResult({
      firstSeenAt,
      differences: [difference({ severity: 'critical', firstSeenAt: firstSeenAt.toISOString() })],
    });
    await expect(send()).rejects.toThrow('HTTP 500');
    passTime(23 * hour);
    receiver.answer = answerWith(200);
    await send();
    passTime(2 * hour);
    receiver.received.length = 0;
    expect((await summarize()).outcome).toEqual({ skipped: 'There was nothing to report' });
    database.update(notification).set({ sentAt: null, createdAt: firstSeenAt }).run();
    expect((await summarize()).contents).toMatchObject([
      { title: 'Fleet, daily summary: 1 critical', body: 'CRITICAL: atlas, Accounts: Something differs.' },
    ]);
  });

  it('says how much had no room', async () => {
    await useTargets('discord');
    const differences = Array.from({ length: 100 }, (_, index) =>
      difference({ id: `user:${index}`, meaning: '*'.repeat(400) }),
    );
    addResult({ severity: 'warning', differences });
    const { contents } = await summarize();
    const [embed] = (contents[0]?.embeds ?? []) as { title: string; description: string }[];
    expect(embed?.title).toContain('100 warnings');
    expect(embed?.description).toMatch(/And 9\d more in Fleet$/);
    expect(embed?.description.length).toBeLessThanOrEqual(4096);
  });
});
