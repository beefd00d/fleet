import { readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  dnsRecord,
  domain,
  event,
  incident,
  job,
  location,
  machine,
  machineAddress,
  monitor,
  monitorResult,
  monitorResultHour,
  monitorState,
  notification,
  sshAccess,
} from '../../src/server/database/schema';
import { machineNamePurpose } from '../../src/server/dns/machineNames';
import { listWarnings } from '../../src/server/machines/warnings';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import type { Access } from '../../src/server/ssh/access';
import {
  deleteMonitor,
  pauseAlerts,
  saveMonitor,
  startMonitorTry,
  switchMonitor,
} from '../../src/server/uptime/changeMonitors';
import { readMonitorChoices } from '../../src/server/uptime/readMonitorChoices';
import { readUptime } from '../../src/server/uptime/readUptime';
import { saveMonitorSchema, type MonitorSettings } from '../../src/shared';
import { checkFrom } from '../../src/worker/uptime/checkFrom';
import { checkDueMonitors, checkMonitors } from '../../src/worker/uptime/checkMonitors';
import { openPlaces } from '../../src/worker/uptime/openPlaces';
import {
  PlaceProblem,
  type Place,
  type Probe,
  type ProbeAnswer,
  type SeenAddress,
} from '../../src/worker/uptime/place';
import { createRemotePlace } from '../../src/worker/uptime/remotePlace';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const { signal } = new AbortController();
const second = 1000;
const start = new Date('2026-12-30T12:00:00Z').getTime();
const address = '192.0.2.10';
const settings = { NODE_ENV: 'production', FLEET_DATA_DIRECTORY: '/nowhere' } as WorkerSettings;

const works: ProbeAnswer = { kind: 'answered', responseMs: 20, statusCode: 200, redirectTo: null };
const broken: ProbeAnswer = { kind: 'answered', responseMs: 20, statusCode: 500, redirectTo: null };
const silent: ProbeAnswer = { kind: 'failed', reason: 'No answer in time' };
const cannot: ProbeAnswer = { kind: 'unknown', reason: 'This machine gave no answer in time' };

type Answers = (probe: Probe) => ProbeAnswer;
let database: Database;
let machines: ReturnType<typeof prepareMachines>;
/** By the name of the place. */
let answers: Record<string, Answers>;
let asked: { place: string; probe: Probe }[];
let names: Record<string, SeenAddress[]>;
let now: number;

const usable = (...addresses: string[]): SeenAddress[] =>
  addresses.map((one) => ({ address: one, family: one.includes(':') ? 'ipv6' : 'ipv4', route: 'usable' }));
const createPlace = (machineId: string, name: string, own: string[] = []): Place => ({
  machineId,
  name,
  ownAddresses: new Set(own),
  resolve: (host) => Promise.resolve(names[host] ?? (/^[\d.]+$|:/.test(host) ? usable(host) : [])),
  ask: (probe) => {
    asked.push({ place: name, probe });
    return Promise.resolve((answers[name] ?? (() => works))(probe));
  },
  close: () => undefined,
});

beforeEach(async () => {
  database = await createDatabase();
  addMissingSchedules(database);
  machines = prepareMachines(database);
  answers = {};
  asked = [];
  names = { 'shop.example.dev': usable(address) };
  now = start;
});

const addMachines = () => {
  const add = (name: string, values = {}) =>
    machines.addMachine({ name, lifecycle: 'active', manageLevel: 'manage', ...values });
  return {
    atlas: add('atlas', { isCentral: true }),
    copper: add('copper'),
    harbor: add('harbor'),
    marble: add('marble'),
  };
};

const defaults = {
  monitorId: null,
  name: 'Shop',
  machineId: null,
  type: 'http',
  target: 'https://shop.example.dev/',
  port: null,
  addressFamily: 'both',
  expect: 'up',
  expectedStatus: ['200'],
  followRedirects: true,
  verifyTls: true,
  reach: 'internet',
  intervalSeconds: 60,
  timeoutSeconds: 10,
  failuresBeforeAlert: 2,
  placeIds: [],
} satisfies MonitorSettings;
const parse = (values: Partial<MonitorSettings>) => saveMonitorSchema.parse({ ...defaults, ...values });
const addMonitor = (values: Partial<MonitorSettings> = {}) => {
  expect(saveMonitor(database, parse(values), actor)).toEqual({ ok: true });
  const added = database
    .select()
    .from(monitor)
    .where(eq(monitor.name, values.name ?? defaults.name))
    .get();
  if (!added) throw new Error('It was not saved');
  return added;
};

/** One look of the scheduler, 30 seconds after the one before. */
const look = async (count = 1) => {
  for (let index = 0; index < count; index += 1) {
    await checkDueMonitors(database, settings, {
      signal,
      now: new Date(now),
      open: (reader, wanted) => {
        const all = reader.select().from(machine).all();
        const places = new Map(
          all
            .filter(({ id, isCentral }) => isCentral || wanted.has(id))
            .map(({ id, name }) => [id, createPlace(id, name ?? '')]),
        );
        const central = places.get(all.find(({ isCentral }) => isCentral)?.id ?? '');
        return central ? { central, get: (id) => places.get(id), close: () => undefined } : null;
      },
    });
    now += 30 * second;
  }
};
const messages = () =>
  database
    .select()
    .from(notification)
    .all()
    .map(({ title }) => title);
const states = () =>
  database
    .select()
    .from(monitorState)
    .all()
    .map(({ state }) => state);

describe('one alert for an outage', () => {
  it('comes within three minutes, and one when it is over', async () => {
    const { atlas, copper } = addMachines();
    addMonitor({ placeIds: [copper.id] });
    await look();
    expect(states()).toEqual(['up']);
    const stoppedAt = now;
    answers = { atlas: () => silent, copper: () => silent };
    while (messages().length === 0) {
      await look();
      expect(now - stoppedAt).toBeLessThan(180 * second);
    }
    expect(messages()).toEqual(['Shop is down']);
    expect(database.select().from(notification).get()).toMatchObject({ severity: null, machineId: null });
    await look(10);
    expect(messages()).toHaveLength(1);
    expect(states()).toEqual(['down']);
    answers = {};
    await look(4);
    expect(messages()).toEqual(['Shop is down', 'Shop works again']);
    expect(database.select().from(incident).all()).toMatchObject([
      { cause: 'No answer in time', locationsFailing: ['atlas', 'copper'], endedAt: expect.any(Date) as Date },
    ]);
    expect(atlas.isCentral).toBe(true);
  });

  it('comes for a status that is not expected, and for a port that should be closed', async () => {
    addMachines();
    answers = { atlas: (probe) => (probe.type === 'tcp' ? works : broken) };
    addMonitor();
    addMonitor({ name: 'Database', type: 'tcp', target: address, port: 5432, expect: 'closed', expectedStatus: [] });
    await look(3);
    expect(messages().sort()).toEqual(['Database is down', 'Shop is down']);
    const bodies = database
      .select()
      .from(notification)
      .all()
      .map(({ body }) => body)
      .join('\n');
    expect(bodies).toContain('It answered with 500');
    expect(bodies).toContain('Port 5432 is open, and it should be closed');
  });

  it('does not come for a closed port that should be closed', async () => {
    addMachines();
    answers = { atlas: () => silent };
    addMonitor({ type: 'tcp', target: address, port: 5432, expect: 'closed', expectedStatus: [] });
    await look(4);
    expect(states()).toEqual(['up']);
    expect(messages()).toEqual([]);
  });

  it('does not come for a single failure that is gone at once', async () => {
    addMachines();
    addMonitor();
    let count = 0;
    answers = { atlas: () => ((count += 1) % 2 === 1 ? silent : works) };
    await look(6);
    expect(states()).toEqual(['up']);
    expect(messages()).toEqual([]);
  });
});

describe('a fault near one place', () => {
  it('shows as partial, or not at all, and raises no alarm', async () => {
    const { copper, harbor } = addMachines();
    addMonitor({ placeIds: [copper.id, harbor.id] });
    answers = { copper: () => silent };
    await look(6);
    expect(states()).toEqual(['partial']);
    answers = { copper: () => cannot };
    await look(4);
    expect(states()).toEqual(['up']);
    answers = { atlas: () => cannot, copper: () => cannot, harbor: () => cannot };
    await look(4);
    expect(states()).toEqual(['unknown']);
    expect(messages()).toEqual([]);
    expect(database.select().from(incident).all()).toEqual([]);
  });

  it('is partial also when exactly half fail, and when only one place is left that can check', async () => {
    const { copper } = addMachines();
    addMonitor({ placeIds: [copper.id] });
    answers = { copper: () => silent };
    await look(4);
    expect(states()).toEqual(['partial']);
    answers = { atlas: () => cannot, copper: () => silent };
    await look(4);
    expect(states()).toEqual(['partial']);
    expect(messages()).toEqual([]);
  });

  it('does not end an outage when the other places fall silent', async () => {
    const { copper } = addMachines();
    addMonitor({ placeIds: [copper.id] });
    answers = { atlas: () => silent, copper: () => silent };
    await look(4);
    answers = { atlas: () => silent, copper: () => cannot };
    await look(4);
    answers = { atlas: () => cannot, copper: () => cannot };
    await look(4);
    expect(states()).toEqual(['unknown']);
    expect(messages()).toEqual(['Shop is down']);
  });
});

describe('the monitors of one machine', () => {
  it('give one message when all fail, and one when all are back', async () => {
    const { harbor } = addMachines();
    names['blog.example.dev'] = usable(address);
    addMonitor({ machineId: harbor.id });
    addMonitor({ name: 'Blog', target: 'https://blog.example.dev/', machineId: harbor.id, intervalSeconds: 300 });
    await look();
    answers = { atlas: () => silent };
    await look(6);
    expect(messages()).toEqual(['All 2 monitors of harbor are down']);
    expect(listWarnings(database).get(harbor.id)?.sort()).toEqual(['Blog is down', 'Shop is down']);
    answers = {};
    await look(12);
    expect(messages()).toEqual(['All 2 monitors of harbor are down', 'The monitors of harbor work again']);
  });

  it('say what is still down when only some come back', async () => {
    const { harbor } = addMachines();
    names['blog.example.dev'] = usable('192.0.2.11');
    addMonitor({ machineId: harbor.id });
    addMonitor({ name: 'Blog', target: 'https://blog.example.dev/', machineId: harbor.id });
    answers = { atlas: () => silent };
    await look(4);
    answers = { atlas: (probe) => (probe.address === address ? works : silent) };
    await look(14);
    expect(messages()).toEqual(['All 2 monitors of harbor are down', 'The monitors of harbor work again in part']);
    answers = {};
    await look(4);
    expect(messages().at(-1)).toBe('Blog works again');
    expect(messages()).toHaveLength(3);
  });

  it('give a message of their own when only one fails', async () => {
    const { harbor } = addMachines();
    names['blog.example.dev'] = usable('192.0.2.11');
    addMonitor({ machineId: harbor.id });
    addMonitor({ name: 'Blog', target: 'https://blog.example.dev/', machineId: harbor.id });
    answers = { atlas: (probe) => (probe.address === address ? silent : works) };
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
  });
});

describe('a pause', () => {
  it('holds back the alert until it is over, and the checks go on', async () => {
    addMachines();
    const { id } = addMonitor();
    expect(pauseAlerts(database, { monitorId: id, machineId: null, hours: 1 }, actor, new Date(now))).toEqual({
      ok: true,
    });
    answers = { atlas: () => silent };
    await look(20);
    expect(states()).toEqual(['down']);
    expect(messages()).toEqual([]);
    await look(110);
    expect(messages()).toEqual(['Shop is down']);
  });

  it('never reports an outage that began and ended in it', async () => {
    const { harbor } = addMachines();
    addMonitor({ machineId: harbor.id });
    pauseAlerts(database, { monitorId: null, machineId: harbor.id, hours: 1 }, actor, new Date(now));
    answers = { atlas: () => silent };
    await look(6);
    answers = {};
    await look(130);
    expect(messages()).toEqual([]);
  });

  it('is there by itself while a job runs on the machine, and shortly after', async () => {
    const { harbor } = addMachines();
    addMonitor({ machineId: harbor.id });
    database.insert(job).values({ type: 'restart_machine', machineId: harbor.id, status: 'running' }).run();
    answers = { atlas: () => silent };
    await look(6);
    expect(messages()).toEqual([]);
    database
      .update(job)
      .set({ status: 'succeeded', finishedAt: new Date(now) })
      .run();
    await look(3);
    expect(messages()).toEqual([]);
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
  });
});

describe('a change of the owner', () => {
  it('ends what was known, without a message', async () => {
    addMachines();
    const { id } = addMonitor();
    answers = { atlas: () => silent };
    await look(4);
    expect(switchMonitor(database, { monitorId: id, enabled: false }, actor)).toEqual({ ok: true });
    await look(4);
    expect(database.select().from(monitorState).all()).toEqual([]);
    expect(database.select().from(incident).all()).toMatchObject([{ endedAt: expect.any(Date) as Date }]);
    switchMonitor(database, { monitorId: id, enabled: true }, actor);
    answers = {};
    await look(2);
    expect(messages()).toEqual(['Shop is down']);
    expect(saveMonitor(database, { ...parse({}), monitorId: id, target: 'https://new.example.dev/' }, actor)).toEqual({
      ok: true,
    });
    expect(states()).toEqual([]);
    expect(deleteMonitor(database, id, actor)).toEqual({ ok: true });
    expect(database.select().from(monitorResult).all()).toEqual([]);
    await look(2);
    expect(messages()).toHaveLength(1);
    expect(database.select().from(event).all().length).toBeGreaterThan(3);
  });

  it('keeps results of a name change, and drops a round that began before a change', async () => {
    addMachines();
    const { id } = addMonitor();
    await look();
    saveMonitor(database, { ...parse({ name: 'Store' }), monitorId: id }, actor);
    expect(states()).toEqual(['up']);
    answers = {
      atlas: () => {
        database.update(monitor).set({ enabled: false }).run();
        return silent;
      },
    };
    await look(2);
    expect(database.select().from(monitorResult).all()).toHaveLength(1);
  });

  it('throws away the results of another target', async () => {
    addMachines();
    const { id } = addMonitor();
    answers = { atlas: () => silent };
    await look(130);
    expect(database.select().from(monitorResultHour).all()).not.toEqual([]);
    const target = 'https://store.example.dev/';
    expect(saveMonitor(database, { ...parse({ target }), monitorId: id }, actor)).toEqual({ ok: true });
    names['store.example.dev'] = usable(address);
    answers = {};
    await look();
    const shown = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0]?.uptime;
    expect(shown?.map(({ upPercent }) => upPercent)).toEqual(['100%', '100%', '100%', '100%']);
  });

  it('is refused for an address that no check would ask', () => {
    addMachines();
    const problem = expect.stringContaining('169.254.169.254') as string;
    const check = { target: 'http://169.254.169.254/' };
    expect(saveMonitor(database, parse(check), actor)).toEqual({ ok: false, problem });
    const {
      name: _name,
      machineId: _machine,
      monitorId: _id,
      intervalSeconds: _every,
      failuresBeforeAlert: _times,
      ...rest
    } = parse(check);
    expect(startMonitorTry(database, rest)).toEqual({ ok: false, problem });
    expect(saveMonitor(database, parse({ target: 'http://10.0.0.5/' }), actor)).toMatchObject({ ok: false });
  });

  it('is refused for a place that is not there', () => {
    addMachines();
    const unknownId = '00000000-0000-4000-8000-000000000000';
    expect(saveMonitor(database, parse({ placeIds: [unknownId] }), actor)).toMatchObject({ ok: false });
    expect(database.select().from(monitor).all()).toEqual([]);
  });
});

describe('the time', () => {
  it('between two checks is that of each monitor', async () => {
    addMachines();
    addMonitor({ intervalSeconds: 300 });
    addMonitor({ name: 'Often', intervalSeconds: 30, target: 'https://shop.example.dev/often' });
    await look(20);
    const count = (path: string) =>
      asked.filter(({ probe }) => probe.type === 'http' && probe.url.pathname === path).length;
    expect(count('/often')).toBe(20);
    expect(count('/')).toBe(2);
  });

  it('is over for hours, which are added up once and count for the percentage', async () => {
    addMachines();
    addMonitor();
    await look(100);
    answers = { atlas: () => silent };
    await look(20);
    await look(120);
    // One more than the minutes, because the first failure is confirmed after 30 seconds.
    const hours = database.select().from(monitorResultHour).all();
    expect(hours[0]).toMatchObject({ okCount: 50, failedCount: 11, unknownCount: 0, averageResponseMs: 20 });
    expect(hours).toHaveLength(1);
    const before = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0]?.uptime;
    expect(before?.every(({ upPercent }) => upPercent === before[0]?.upPercent)).toBe(true);
    const family = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0];
    expect(family?.places[0]?.averageMs).toBe(20);
    await look(2);
    expect(database.select().from(monitorResultHour).all()).toHaveLength(2);
    // Nothing counts twice after an hour was added up.
    const total = database.select().from(monitorResult).all().length;
    const ok = database.select().from(monitorResult).where(eq(monitorResult.ok, true)).all().length;
    const shown = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0]?.uptime[0];
    expect(shown?.upPercent).toBe(`${Math.floor((ok / total) * 10_000) / 100}%`);
  });

  it('counts on after the clock was ahead once', async () => {
    addMachines();
    addMonitor();
    now += 48 * 3600 * second;
    await look();
    now = start;
    await look(130);
    // Of the two hours since, beside the one that lies ahead.
    expect(database.select().from(monitorResultHour).all().length).toBeGreaterThan(0);
    const [share] = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0]?.uptime ?? [];
    expect(share?.upPercent).toBe('100%');
  });

  it('that nobody could check is left out of the percentage and shown', async () => {
    addMachines();
    addMonitor();
    await look(6);
    answers = { atlas: () => cannot };
    await look(2);
    const [share] = readUptime(database, settings, { now: new Date(now) }).monitors[0]?.families[0]?.uptime ?? [];
    expect(share).toEqual({ days: 1, upPercent: '100%', unknownPercent: '25%' });
  });
});

const target = {
  type: 'http' as const,
  target: 'https://shop.example.dev/',
  port: null,
  addressFamily: 'both' as const,
  expect: 'up' as const,
  expectedStatus: ['200'],
  followRedirects: true,
  verifyTls: true,
  reach: 'internet' as const,
  timeoutSeconds: 10,
};
const from = (values: Partial<typeof target> = {}, own: string[] = []) => {
  const place = createPlace('00000000-0000-4000-8000-000000000001', 'atlas', own);
  return checkFrom(place, { ...target, ...values }, { signal, resolver: place, limit: AbortSignal.timeout(5000) });
};
const leadTo = (redirectTo: string): ProbeAnswer => ({ ...works, statusCode: 302, redirectTo });

describe('a place', () => {
  const wayIn = { host: '192.0.2.77', port: 22, username: 'root', hostKey: 'ssh-ed25519 AAAAexample' } as const;
  const openAll = (machineIds: string[]) => {
    const places = openPlaces(database, new Set(machineIds), workerSettings());
    if (!places) throw new Error('There is no central machine');
    return places;
  };
  const workerSettings = () =>
    parseWorkerSettings({ FLEET_DATA_DIRECTORY: createTemporaryDirectory(), FLEET_SECRET_KEY: 'a'.repeat(64) });
  const findProblem = (place: Place | undefined) =>
    place?.resolve('shop.example.dev', signal).then(
      () => null,
      (error: unknown) => error,
    );

  it('that is gone for good does not keep the others from raising the alarm', async () => {
    const { copper, harbor, marble } = addMachines();
    database.update(machine).set({ lifecycle: 'retired' }).where(eq(machine.id, copper.id)).run();
    const add = (machineId: string, status: 'refused' | 'unreachable') =>
      database
        .insert(sshAccess)
        .values({ ...wayIn, machineId, method: 'fleet_key', status })
        .run();
    add(harbor.id, 'refused');
    add(marble.id, 'unreachable');
    const places = openAll([copper.id, harbor.id, marble.id]);
    expect(await findProblem(places.get(copper.id))).toMatchObject({ isLasting: true });
    expect(await findProblem(places.get(harbor.id))).toMatchObject({ isLasting: true });
    places.close();
    const lasting = {
      ...createPlace(copper.id, 'copper'),
      resolve: () => Promise.reject(new PlaceProblem('Gone', true)),
    };
    const [result] = await checkFrom(lasting, target, { signal, resolver: lasting, limit: AbortSignal.timeout(5000) });
    expect(result).toMatchObject({ ok: null, isExcluded: true });
  });

  it('leaves no keys behind when a check goes on after its round', async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-uptime-keys-'));
    const access = {
      ...wayIn,
      id: '00000000-0000-4000-8000-000000000002',
      method: 'fleet_key',
      status: 'working',
      route: { kind: 'direct' },
    } as unknown as Access;
    const place = createRemotePlace(
      { machineId: '1', name: 'copper', ownAddresses: new Set() },
      access,
      workerSettings(),
    );
    const early = findProblem(place);
    place.close();
    expect(await early).toBeInstanceOf(PlaceProblem);
    expect(await findProblem(place)).toBeInstanceOf(PlaceProblem);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-uptime-keys-'))).toEqual(before);
  });

  it('looks up a name of the tailnet itself when the machine of Fleet does not know it', async () => {
    const tailnet = '100.64.0.9';
    const resolver = createPlace('00000000-0000-4000-8000-000000000001', 'atlas');
    const place = {
      ...createPlace('00000000-0000-4000-8000-000000000002', 'copper'),
      resolve: () => Promise.resolve(usable(tailnet)),
    };
    const check = { ...target, target: 'http://inside.example.dev/', reach: 'tailnet' as const };
    const [result] = await checkFrom(place, check, { signal, resolver, limit: AbortSignal.timeout(5000) });
    expect(result).toMatchObject({ ok: true });
  });
});

describe('a check from one place', () => {
  it('reports both families for themselves, and leaves out one that the name does not have', async () => {
    expect(await from()).toMatchObject([
      { family: 'ipv4', ok: true },
      { family: 'ipv6', ok: null, isExcluded: true },
    ]);
    names['shop.example.dev'] = usable(address, '2001:db8::1');
    answers = { atlas: (probe) => (probe.address.includes(':') ? silent : works) };
    expect(await from()).toMatchObject([
      { family: 'ipv4', ok: true },
      { family: 'ipv6', ok: false },
    ]);
  });

  it('never asks its own address', async () => {
    expect(await from({}, [address])).toMatchObject([{ ok: null, isExcluded: true }, {}]);
    names['shop.example.dev'] = [{ address, family: 'ipv4', route: 'own' }];
    expect(await from()).toMatchObject([{ ok: null, isExcluded: true }, {}]);
    expect(asked).toEqual([]);
  });

  it.each(['127.0.0.1', '169.254.169.254', '172.17.0.2', '10.0.0.1', '100.64.0.9', '::1'])(
    'never asks %s, whatever a name points at',
    async (hostile) => {
      names['shop.example.dev'] = usable(hostile);
      const results = await from();
      expect(results.some(({ ok }) => ok === false)).toBe(true);
      names['shop.example.dev'] = usable(address, hostile);
      await from();
      expect(asked.filter(({ probe }) => probe.address === hostile)).toEqual([]);
    },
  );

  it.each([
    'http://127.0.0.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/',
    'http://2130706433/',
    'http://localhost/',
    'http://inside.example.dev/',
    'file:///etc/passwd',
    '//172.17.0.1/',
  ])('never follows a redirect to %s', async (redirectTo) => {
    names['inside.example.dev'] = usable('172.18.0.3');
    names.localhost = usable('127.0.0.1');
    answers = { atlas: () => leadTo(redirectTo) };
    expect(await from({ addressFamily: 'both' })).toMatchObject([{ family: 'ipv4', ok: false }, {}]);
    expect(asked).toHaveLength(1);
  });

  it('looks up the name of every redirect, and stops one without an end', async () => {
    names['www.example.dev'] = usable('192.0.2.20');
    answers = { atlas: ({ address: at }) => (at === address ? leadTo('https://www.example.dev/home') : works) };
    expect(await from()).toMatchObject([{ ok: true, statusCode: 200, responseMs: 40 }, {}]);
    expect(asked.map(({ probe }) => probe.address)).toEqual([address, '192.0.2.20']);
    expect(await from({ followRedirects: false, expectedStatus: ['302'] })).toMatchObject([{ ok: true }, {}]);
    asked = [];
    answers = { atlas: () => leadTo('/again') };
    expect(await from()).toMatchObject([{ ok: false }, {}]);
    expect(asked).toHaveLength(6);
  });
});

describe('the form', () => {
  const addPlace = (
    name: string,
    [country, code]: [string, string],
    values: Partial<typeof machine.$inferInsert> = {},
  ) => {
    const place = database
      .insert(location)
      .values({ unlocode: `${country} ${code.toUpperCase()}`, country, code, city: code, inUse: true })
      .returning()
      .get();
    const added = machines.addMachine({
      name,
      lifecycle: 'active',
      manageLevel: 'manage',
      locationId: place.id,
      ...values,
    });
    database
      .insert(sshAccess)
      .values({ machineId: added.id, host: '100.64.0.9', username: 'root', method: 'fleet_key', status: 'working' })
      .run();
    return added;
  };

  it('offers places far apart, those at home last and never as a suggestion', () => {
    addMachines();
    addPlace('attic', ['FR', 'par'], { hosting: 'home' });
    addPlace('birch', ['US', 'lax']);
    addPlace('cedar', ['DE', 'fra']);
    addPlace('delta', ['DE', 'ber']);
    addPlace('ember', ['DE', 'muc'], { manageLevel: 'record' });
    const { places } = readMonitorChoices(database, 'ubuntu');
    expect(places.map(({ name, isHome, isSuggested }) => [name, isHome, isSuggested])).toEqual([
      // In another city of the country of atlas, after another country was taken.
      ['birch', false, true],
      ['cedar', false, true],
      ['delta', false, false],
      ['attic', true, false],
    ]);
  });

  it('suggests the names that point at a machine, until they have a monitor', () => {
    const { copper, harbor } = addMachines();
    const at = { machineId: copper.id, source: 'entered', isPrimary: true, firstSeenAt: new Date(now) } as const;
    const addresses = [
      { ...at, address, family: 'ipv4', scope: 'public' },
      { ...at, address: '10.0.0.5', family: 'ipv4', scope: 'private' },
    ] as const;
    database
      .insert(machineAddress)
      .values([...addresses])
      .run();
    const { id: domainId } = database
      .insert(domain)
      .values({ name: 'example.dev', provider: 'porkbun', managed: true })
      .returning()
      .get();
    const record = { domainId, type: 'A', content: address, owner: 'external' } as const;
    database
      .insert(dnsRecord)
      .values([
        { ...record, name: 'shop', runsOnMachineId: harbor.id },
        { ...record, name: '*.apps' },
        { ...record, name: 'copper', purpose: machineNamePurpose },
        { ...record, name: 'inside', content: '10.0.0.5' },
      ])
      .run();
    expect(readMonitorChoices(database, 'ubuntu').suggestions).toEqual([
      {
        name: 'shop.example.dev',
        type: 'http',
        target: 'https://shop.example.dev/',
        port: null,
        reach: 'internet',
        machineId: harbor.id,
        machineName: 'harbor',
      },
    ]);
    addMonitor();
    expect(readMonitorChoices(database, 'ubuntu').suggestions).toEqual([]);
  });
});

it('checks nothing while Fleet runs for development', async () => {
  const outcome = await checkMonitors(database, { ...settings, NODE_ENV: 'development' }, signal, []);
  expect(outcome).toHaveProperty('skipped');
});

it('says why nothing can be checked before the central machine is registered', async () => {
  addMonitor();
  await expect(look()).rejects.toThrow('not registered');
});
