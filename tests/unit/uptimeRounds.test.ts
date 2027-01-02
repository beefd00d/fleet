import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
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
import { saveAudit } from '../../src/server/detection/savedAudit';
import { machineNamePurpose } from '../../src/server/dns/machineNames';
import { listWarnings } from '../../src/server/machines/warnings';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import type { Access } from '../../src/server/ssh/access';
import { makeMissingFleetKeys } from '../../src/server/ssh/fleetKeys';
import {
  deleteMonitor,
  pauseAlerts,
  saveMonitor,
  startMonitorTry,
  switchMonitor,
} from '../../src/server/uptime/changeMonitors';
import { readMonitorChoices } from '../../src/server/uptime/readMonitorChoices';
import { listUnsureMonitors, readUptime } from '../../src/server/uptime/readUptime';
import { parseAudit, saveMonitorSchema, type AddressFamily, type MonitorSettings } from '../../src/shared';
import { checkFrom, faultOfFleet } from '../../src/worker/uptime/checkFrom';
import { checkDueMonitors, checkMonitors } from '../../src/worker/uptime/checkMonitors';
import { openPlaces } from '../../src/worker/uptime/openPlaces';
import {
  PlaceProblem,
  type Lookup,
  type Place,
  type Probe,
  type ProbeAnswer,
  type SeenAddress,
} from '../../src/worker/uptime/place';
import { createRemotePlace } from '../../src/worker/uptime/remotePlace';
import { expectReadableEntries } from '../readableEntries';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'owner@example.dev';
const { signal } = new AbortController();
const second = 1000;
const onFault = (error: unknown) => faults.push(error);
const start = new Date('2026-12-30T12:00:00Z').getTime();
const address = '192.0.2.10';
const settings = { NODE_ENV: 'production', FLEET_DATA_DIRECTORY: '/nowhere' } as WorkerSettings;

const works: ProbeAnswer = { kind: 'answered', responseMs: 20, statusCode: 200, redirectTo: null };
const broken: ProbeAnswer = { kind: 'answered', responseMs: 20, statusCode: 500, redirectTo: null };
const silent: ProbeAnswer = { kind: 'failed', reason: 'No response in time' };
const cannot: ProbeAnswer = { kind: 'unknown', reason: 'This machine did not respond in time' };

type Answers = (probe: Probe) => ProbeAnswer;
let database: Database;
let machines: ReturnType<typeof prepareMachines>;
/** By the name of the place. */
let answers: Record<string, Answers>;
let asked: { place: string; probe: Probe }[];
let names: Record<string, SeenAddress[]>;
/** Whose name servers say nothing. */
let unanswered: Map<string, readonly AddressFamily[]>;
/** By the name of the place, for one that sees something else than the others. */
let lookups: Record<string, () => Lookup>;
let faults: unknown[];
let now: number;

const usable = (...addresses: string[]): SeenAddress[] =>
  addresses.map((one) => ({ address: one, family: one.includes(':') ? 'ipv6' : 'ipv4', route: 'usable' }));
const createPlace = (machineId: string, name: string, own: string[] = []): Place => ({
  machineId,
  name,
  ownAddresses: new Set(own),
  resolve: async (host) =>
    Promise.resolve(
      lookups[name]?.() ?? {
        addresses: names[host] ?? (/^[\d.]+$|:/.test(host) ? usable(host) : []),
        unanswered: unanswered.get(host) ?? [],
      },
    ),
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
  unanswered = new Map();
  lookups = {};
  faults = [];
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
    expectReadableEntries(database, [/^Shop is down$/, /^Shop works again$/]);
    expect(database.select().from(incident).all()).toMatchObject([
      { cause: 'No response in time', locationsFailing: ['atlas', 'copper'], endedAt: expect.any(Date) as Date },
    ]);
    expect(atlas.isCentral).toBe(true);
  });

  it('has one of its own for a certificate that ends soon', async () => {
    addMachines();
    addMonitor();
    answers = { atlas: () => ({ ...works, certificateExpiresAt: new Date(now + 3 * 24 * 3600 * second) }) };
    await look(2);
    expect(messages()).toEqual(['The certificate of Shop expires soon']);
    expectReadableEntries(database, [/expires soon$/]);
  });

  it('comes for a status that is not expected, and for a port that should be closed', async () => {
    addMachines();
    answers = { atlas: (probe) => (probe.type === 'tcp' ? works : broken) };
    addMonitor();
    addMonitor({ name: 'Database', type: 'tcp', target: address, port: 5432, expect: 'closed', expectedStatus: [] });
    await look(3);
    expect(messages().sort()).toEqual(['Database is open, but should be closed', 'Shop is down']);
    const bodies = database
      .select()
      .from(notification)
      .all()
      .map(({ body }) => body)
      .join('\n');
    expect(bodies).toContain('It responded with status 500');
    expect(bodies).toContain('Port 5432 is open, but should be closed');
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
    expectReadableEntries(database, [/are down$/, /again in part$/]);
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

describe('an outage that nobody was told', () => {
  const lose = () => {
    throw new PlaceProblem('This machine refused the login', true);
  };

  it('ends when the only place that can still look says that it works', async () => {
    const { copper, harbor } = addMachines();
    const { id } = addMonitor({ addressFamily: 'ipv4', placeIds: [copper.id, harbor.id] });
    pauseAlerts(database, { monitorId: id, machineId: null, hours: 1 }, actor, new Date(now));
    answers = { atlas: () => silent, copper: () => silent, harbor: () => silent };
    await look(6);
    expect(states()).toEqual(['down']);
    answers = {};
    lookups = { copper: lose, harbor: lose };
    await look(130);
    expect(messages()).toEqual([]);
    expect(states()).toEqual(['up']);
    expect(database.select().from(incident).all()).toMatchObject([{ endedAt: expect.any(Date) as Date }]);
  });

  it('is not told while no place can look, and is told when one sees it again', async () => {
    addMachines();
    const { id } = addMonitor({ addressFamily: 'ipv4' });
    pauseAlerts(database, { monitorId: id, machineId: null, hours: 1 }, actor, new Date(now));
    answers = { atlas: () => silent };
    await look(6);
    lookups = { atlas: lose };
    await look(130);
    expect(messages()).toEqual([]);
    lookups = {};
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
  });
});

it('looks at the usual interval when no place is left after one failure, and then forgets it', async () => {
  addMachines();
  addMonitor({ addressFamily: 'ipv4', intervalSeconds: 3600 });
  answers = { atlas: () => silent };
  await look();
  let looks = 0;
  lookups = {
    atlas: () => {
      looks += 1;
      throw new PlaceProblem('This machine did not respond in time');
    },
  };
  await look(100);
  // Some minutes of looking soon again, and no more.
  expect(looks).toBeLessThan(13);
  lookups = {};
  now += 3600 * second;
  await look();
  expect(messages()).toEqual([]);
  await look();
  expect(messages()).toEqual(['Shop is down']);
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
  return checkFrom(
    place,
    { ...target, ...values },
    { signal, resolver: place, limit: AbortSignal.timeout(5000), onFault },
  );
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
    const [result] = await checkFrom(lasting, target, {
      signal,
      resolver: lasting,
      limit: AbortSignal.timeout(5000),
      onFault,
    });
    expect(result).toMatchObject({ ok: null, excludedBy: 'place' });
  });

  it('leaves no keys behind when a check goes on after its round', async () => {
    const access = {
      ...wayIn,
      id: '00000000-0000-4000-8000-000000000002',
      method: 'fleet_key',
      status: 'working',
      route: { kind: 'direct' },
    } as unknown as Access;
    const place = createRemotePlace({ machineId: '1', name: 'copper', ownAddresses: new Set() }, access, {
      database,
      settings: workerSettings(),
    });
    const early = findProblem(place);
    place.close();
    expect(await early).toBeInstanceOf(PlaceProblem);
    expect(await findProblem(place)).toBeInstanceOf(PlaceProblem);
    expect(readdirSync(tmpdir()).filter((name) => name.startsWith('fleet-uptime-keys-'))).toEqual([]);
  });

  it('looks up a name of the tailnet itself when the machine of Fleet does not know it', async () => {
    const tailnet = '100.64.0.9';
    const resolver = createPlace('00000000-0000-4000-8000-000000000001', 'atlas');
    const place = {
      ...createPlace('00000000-0000-4000-8000-000000000002', 'copper'),
      resolve: () => Promise.resolve({ addresses: usable(tailnet), unanswered: [] }),
    };
    const check = { ...target, target: 'http://inside.example.dev/', reach: 'tailnet' as const };
    const [result] = await checkFrom(place, check, { signal, resolver, limit: AbortSignal.timeout(5000), onFault });
    expect(result).toMatchObject({ ok: true });
  });

  it('does not say of a name of the tailnet that it has no IPv6 address when it has none itself', async () => {
    const tailnet = '100.64.0.9';
    names['inside.example.dev'] = usable(tailnet);
    const resolver = createPlace('00000000-0000-4000-8000-000000000001', 'atlas');
    const place = {
      ...createPlace('00000000-0000-4000-8000-000000000002', 'copper'),
      resolve: () => Promise.resolve({ addresses: usable(tailnet), unanswered: [], isWithoutIpv6: true }),
    };
    const check = {
      ...target,
      target: 'http://inside.example.dev/',
      reach: 'tailnet' as const,
      addressFamily: 'both' as const,
    };
    const results = await checkFrom(place, check, { signal, resolver, limit: AbortSignal.timeout(5000), onFault });
    expect(results).toMatchObject([{ ok: true }, { excludedBy: 'place' }]);
  });
});

describe('a check from one place', () => {
  it('reports both families for themselves, and leaves out one that the name does not have', async () => {
    expect(await from()).toMatchObject([
      { family: 'ipv4', ok: true },
      { family: 'ipv6', ok: null, excludedBy: 'name' },
    ]);
    names['shop.example.dev'] = usable(address, '2001:db8::1');
    answers = { atlas: (probe) => (probe.address.includes(':') ? silent : works) };
    expect(await from()).toMatchObject([
      { family: 'ipv4', ok: true },
      { family: 'ipv6', ok: false },
    ]);
  });

  it('never asks its own address', async () => {
    expect(await from({}, [address])).toMatchObject([{ ok: null, excludedBy: 'place' }, {}]);
    names['shop.example.dev'] = [{ address, family: 'ipv4', route: 'own' }];
    expect(await from()).toMatchObject([{ ok: null, excludedBy: 'place' }, {}]);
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

  it.each<[string, object, (number | null)[]]>([
    ['with Tailscale Serve', { serve: { status: 'known', value: { ports: [8443, 50_000] } } }, [8443, 50_000, 40_000]],
    ['with an audit that could not ask for it', { serve: { status: 'unknown', reason: 'timed out' } }, [40_000]],
    ['with an audit that does not know it yet', {}, [40_000]],
  ])('suggests what listens on the tailnet, and of tailscaled only what Serve offers: %s', (_, tailscale, ports) => {
    const { copper } = addMachines();
    database
      .insert(machineAddress)
      .values({
        machineId: copper.id,
        address: '100.64.0.7',
        family: 'ipv4',
        scope: 'tailnet',
        source: 'detected',
        isPrimary: true,
        firstSeenAt: new Date(now),
      })
      .run();
    const listener = (port: number, program: string) => ({
      protocol: 'tcp',
      address: '100.64.0.7',
      interface: 'tailscale0',
      port,
      scope: 'tailnet',
      processes: [{ program }],
    });
    const audit = parseAudit({
      schema_version: 1,
      sections: {
        exposure: {
          listening: {
            status: 'known',
            // The first two are ports of its own, one of them outside the usual range for that.
            value: [
              ...[59_376, 61_493, 8443, 50_000].map((port) => listener(port, 'tailscaled')),
              listener(40_000, 'postgres'),
            ],
          },
        },
        tailscale,
      },
    });
    if (!audit) throw new Error('The audit has another form');
    database.transaction((transaction) => saveAudit(transaction, copper.id, audit, new Date(now)));
    expect(readMonitorChoices(database, 'ubuntu').suggestions.map(({ port, reach }) => [port, reach])).toEqual(
      ports.map((port) => [port, 'tailnet']),
    );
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

describe('a fault of Fleet', () => {
  it('never looks like a place that could not check, and the owner hears about it once a day', async () => {
    addMachines();
    addMonitor({ addressFamily: 'ipv4' });
    addMonitor({ name: 'Blog', target: 'https://shop.example.dev/blog' });
    answers = {
      atlas: (probe) => {
        if (probe.type === 'http' && probe.url.pathname === '/') throw new RangeError('The value is out of range');
        return works;
      },
    };
    const problem = 'Fleet itself failed while it checked Shop: The value is out of range';
    await expect(look()).rejects.toThrow(problem);
    now += 60 * second;
    await expect(look()).rejects.toThrow(problem);
    // The round is saved all the same.
    expect(states().sort()).toEqual(['unknown', 'up']);
    expect(database.select().from(monitorResult).all()).toContainEqual(
      expect.objectContaining({ ok: null, error: faultOfFleet }),
    );
    expect(messages()).toEqual(['Fleet cannot check some of your monitors']);
    expect(database.select().from(notification).get()?.body).toContain(problem);
    expectReadableEntries(database, [/^Fleet cannot check/]);
    now += 24 * 3600 * second;
    await expect(look()).rejects.toThrow(problem);
    expect(messages()).toHaveLength(2);
  });
});

describe('a second fault of Fleet on the same day', () => {
  const failAt = (...paths: string[]) => {
    answers = {
      atlas: (probe) => {
        if (probe.type === 'http' && paths.includes(probe.url.pathname))
          throw new RangeError('The value is out of range');
        return works;
      },
    };
  };
  const bodies = () =>
    database
      .select()
      .from(notification)
      .all()
      .map(({ body }) => body);

  it('is told when it reaches another monitor, and only then', async () => {
    addMachines();
    addMonitor({ addressFamily: 'ipv4' });
    addMonitor({ name: 'Blog', addressFamily: 'ipv4', target: 'https://shop.example.dev/blog' });
    failAt('/');
    for (let count = 0; count < 3; count += 1) {
      await expect(look()).rejects.toThrow('checked Shop:');
      now += 60 * second;
    }
    failAt('/', '/blog');
    for (let count = 0; count < 4; count += 1) {
      await look().catch(() => undefined);
      now += 60 * second;
    }
    expect(bodies()).toEqual([
      expect.stringContaining('checked Shop:') as string,
      expect.stringContaining('checked Shop, Blog:') as string,
    ]);
  });

  it('is told at most five times, and the last one says so', async () => {
    addMachines();
    const paths = Array.from({ length: 8 }, (_, index) => `/page-${index}`);
    paths.forEach((path) =>
      addMonitor({ name: path, addressFamily: 'ipv4', target: `https://shop.example.dev${path}` }),
    );
    for (let count = 1; count <= paths.length; count += 1) {
      failAt(...paths.slice(0, count));
      await expect(look()).rejects.toThrow();
      now += 60 * second;
    }
    expect(bodies()).toHaveLength(5);
    expect(bodies().filter((body) => body.includes('the last message about it today'))).toEqual([bodies().at(-1)]);
  });
});

describe('a place that refuses the login', () => {
  it.each([
    ['root@192.0.2.77: Permission denied (publickey).', 255],
    ['Password change required but no TTY available.', 1],
    ['# Tailscale SSH requires an additional check.', 255],
  ])('is remembered at once, asked no more, and does not hold back the alert: %s', async (text, code) => {
    const { copper } = addMachines();
    const own = parseWorkerSettings({
      NODE_ENV: 'production',
      FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
      FLEET_SECRET_KEY: 'a'.repeat(64),
    });
    await makeMissingFleetKeys(database, own);
    const programs = createTemporaryDirectory();
    const calls = join(programs, 'calls');
    writeFileSync(
      join(programs, 'ssh'),
      `#!/bin/sh\ncase "$*" in *"-O exit"*) exit 0 ;; esac\necho 1 >>${calls}\necho '${text}' >&2\nexit ${code}\n`,
      { mode: 0o755 },
    );
    vi.stubEnv('PATH', `${programs}:${process.env.PATH}`);
    onTestFinished(() => void vi.unstubAllEnvs());
    database
      .insert(sshAccess)
      .values({
        machineId: copper.id,
        host: '192.0.2.77',
        port: 22,
        username: 'root',
        hostKey: 'ssh-ed25519 AAAAexample',
        method: 'fleet_key',
        status: 'working',
      })
      .run();
    addMonitor({ placeIds: [copper.id] });
    answers = { atlas: () => silent };
    for (let index = 0; index < 4; index += 1) {
      await checkDueMonitors(database, own, {
        signal,
        now: new Date(now),
        open: (...parameters) => {
          const places = openPlaces(...parameters);
          const central = createPlace(places?.central.machineId ?? '', 'atlas');
          return places && { ...places, central, get: (id) => (id === central.machineId ? central : places.get(id)) };
        },
      });
      now += 30 * second;
    }
    expect(readFileSync(calls, 'utf8').trim().split('\n')).toHaveLength(1);
    expect(database.select().from(sshAccess).get()?.status).toBe('refused');
    expect(database.select().from(event).where(eq(event.type, 'login_refused')).all()).toHaveLength(
      text.includes('denied') ? 1 : 0,
    );
    expect(states()).toEqual(['down']);
    expect(messages()).toEqual(['Shop is down']);
  });
});

describe('a port that should be closed', () => {
  const closed = {
    type: 'tcp',
    port: 5432,
    expect: 'closed',
    expectedStatus: [],
    target: address,
  } satisfies Partial<MonitorSettings>;

  it('does not count when a whole machine is gone', async () => {
    const { harbor } = addMachines();
    addMonitor({ machineId: harbor.id });
    addMonitor({ name: 'Blog', target: 'https://shop.example.dev/blog', machineId: harbor.id });
    addMonitor({ ...closed, name: 'Database', machineId: harbor.id });
    await look();
    answers = { atlas: () => silent };
    await look(6);
    expect(messages()).toEqual(['All 2 monitors of harbor that expect a response are down']);
  });

  it('is told as what happened, also when it is over', async () => {
    const { harbor } = addMachines();
    addMonitor({ ...closed, name: 'Database', machineId: harbor.id });
    await look(4);
    expect(messages()).toEqual(['Database is open, but should be closed']);
    expect(listWarnings(database).get(harbor.id)).toEqual(['Database is open, but should be closed']);
    answers = { atlas: () => silent };
    await look(4);
    expect(messages().at(-1)).toBe('Database is closed again');
    expect(database.select().from(notification).all().at(-1)?.body).toMatch(/^Open for /);
  });
});

describe('the name servers of a website', () => {
  it.each([
    ['ipv4', 'both', ['ipv4']],
    ['ipv4', 'ipv4', ['ipv4']],
    ['ipv6', 'ipv6', ['ipv6']],
    ['ipv4', 'both', ['ipv6']],
  ] as const)(
    'that fall silent are an outage over %s of a monitor for %s, also while one answer is remembered (silent: %s)',
    async (family, addressFamily, silentFamilies) => {
      const { copper } = addMachines();
      addMonitor({ placeIds: [copper.id], addressFamily });
      names = {};
      unanswered.set('shop.example.dev', silentFamilies);
      await look(6);
      expect(messages()).toEqual(['Shop is down']);
      expect(database.select().from(incident).all()).toMatchObject([{ addressFamily: family }]);
    },
  );

  it('that give no answer to most places are an outage', async () => {
    const { copper } = addMachines();
    addMonitor({ placeIds: [copper.id] });
    await look();
    names = {};
    unanswered.set('shop.example.dev', ['ipv4', 'ipv6']);
    await look(6);
    expect(messages()).toEqual(['Shop is down']);
    expect(database.select().from(notification).get()?.body).toContain(
      'The nameservers of shop.example.dev do not respond',
    );
  });
});

it.each([['ipv4', 'ipv6'], ['ipv4']] as const)(
  'does not end an outage over IPv6 when the name has no address at all any more (%s)',
  async (...silentFamilies) => {
    addMachines();
    names['shop.example.dev'] = usable(address, '2001:db8::1');
    addMonitor();
    answers = { atlas: (probe) => (probe.address.includes(':') ? silent : works) };
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
    names = {};
    unanswered.set('shop.example.dev', silentFamilies);
    await look(6);
    expect(messages()).toEqual(['Shop is down']);
    expect(database.select().from(incident).where(eq(incident.addressFamily, 'ipv6')).get()).toMatchObject({
      endedAt: null,
    });
  },
);

describe('an outage over IPv6', () => {
  const both = usable(address, '2001:db8::1');
  const onlyFour: Lookup = { addresses: usable(address), unanswered: [] };
  const withoutIpv6: Lookup = { ...onlyFour, isWithoutIpv6: true };
  const sixIsDown = (probe: Probe) => (probe.address.includes(':') ? silent : works);
  const refuse = () => {
    throw new PlaceProblem('This machine refused the login', true);
  };
  const stateOfSix = () =>
    database.select().from(monitorState).where(eq(monitorState.addressFamily, 'ipv6')).get()?.state;
  const incidents = () => database.select().from(incident).all();

  it.each([
    ['gives no answer', () => ({ addresses: usable(address), unanswered: ['ipv6'] }) satisfies Lookup],
    ['says nothing for both', () => ({ addresses: [], unanswered: ['ipv4', 'ipv6'] }) satisfies Lookup],
  ])('goes on when the name server %s for one look', async (_case, answer) => {
    addMachines();
    names['shop.example.dev'] = both;
    addMonitor();
    answers = { atlas: sixIsDown };
    await look(4);
    lookups = { atlas: answer };
    await look();
    lookups = {};
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
    expect(incidents()).toMatchObject([{ addressFamily: 'ipv6', endedAt: null }]);
  });

  it('is told although every second look gets no answer about it', async () => {
    addMachines();
    names['shop.example.dev'] = both;
    addMonitor();
    answers = { atlas: sixIsDown };
    for (let count = 0; count < 4; count += 1) {
      lookups = {};
      await look();
      lookups = { atlas: () => ({ addresses: usable(address), unanswered: ['ipv6'] }) };
      await look();
    }
    expect(messages()).toEqual(['Shop is down']);
  });

  it('is over when the name server says that there is no such address any more', async () => {
    addMachines();
    names['shop.example.dev'] = both;
    addMonitor();
    answers = { atlas: sixIsDown };
    await look(4);
    names['shop.example.dev'] = usable(address);
    await look(2);
    expect(messages()).toEqual(['Shop is down', 'Shop works again']);
    expect(stateOfSix()).toBeUndefined();
  });

  it.each([
    ['refuses the login, is retired or is no longer checked', refuse],
    ['has lost its IPv6', () => withoutIpv6],
    [
      'has lost its way there',
      () => ({
        addresses: [...usable(address), { address: '2001:db8::1', family: 'ipv6', route: 'no_route' }],
        unanswered: [],
      }),
    ],
  ] satisfies [string, () => Lookup][])('does not end when the only place that sees it %s', async (_case, lose) => {
    const { copper } = addMachines();
    addMonitor({ placeIds: [copper.id] });
    names['shop.example.dev'] = both;
    answers = { copper: sixIsDown };
    lookups = { atlas: () => withoutIpv6 };
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
    lookups = { atlas: () => withoutIpv6, copper: lose };
    await look(4);
    expect(messages()).toEqual(['Shop is down']);
    expect(incidents()).toMatchObject([{ endedAt: null }]);
    // It is back, and so is the site.
    lookups = { atlas: () => withoutIpv6 };
    answers = {};
    await look(2);
    expect(messages()).toEqual(['Shop is down', 'Shop works again']);
  });

  it('is looked at no more often when no place is left for it', async () => {
    const { copper } = addMachines();
    addMonitor({ placeIds: [copper.id], intervalSeconds: 3600 });
    names['shop.example.dev'] = both;
    answers = { copper: sixIsDown };
    lookups = { atlas: () => withoutIpv6 };
    await look(4);
    lookups = { atlas: () => withoutIpv6, copper: refuse };
    now += 3600 * second;
    await look();
    asked = [];
    await look(20);
    expect(asked).toEqual([]);
    expect(incidents()).toMatchObject([{ endedAt: null }]);
  });

  it('shows nothing for a family that no place can use, without an outage', async () => {
    addMachines();
    addMonitor();
    lookups = { atlas: () => withoutIpv6 };
    await look(2);
    expect(states()).toEqual(['up']);
  });
});

it.each([
  ['refuses the login', true],
  ['falls silent', false],
])('keeps an outage that most places saw when one of them %s', async (_case, isLasting) => {
  const { copper, harbor } = addMachines();
  addMonitor({ addressFamily: 'ipv4', placeIds: [copper.id, harbor.id] });
  answers = { copper: () => silent, harbor: () => silent };
  await look(4);
  expect(messages()).toEqual(['Shop is down']);
  const lose = () => {
    throw new PlaceProblem('This machine cannot check', isLasting);
  };
  lookups = { copper: lose };
  await look(4);
  expect(states()).toEqual(['down']);
  lookups = { copper: lose, harbor: lose };
  await look(4);
  expect(messages()).toEqual(['Shop is down']);
  lookups['copper-two'] = lose;
  database.update(machine).set({ name: 'copper-two' }).where(eq(machine.id, copper.id)).run();
  await look(2);
  expect(messages()).toEqual(['Shop is down']);
  // One that can look says that it works, and with the machine of Fleet that is most of them.
  lookups = { 'copper-two': lose };
  answers = {};
  await look(2);
  expect(messages()).toEqual(['Shop is down', 'Shop works again']);
});

it.each(['ipv4', 'ipv6'] as const)('takes a lost answer about %s for no failure of the name', async (family) => {
  const place = {
    ...createPlace('00000000-0000-4000-8000-000000000001', 'atlas'),
    resolve: () =>
      Promise.resolve({ addresses: family === 'ipv4' ? usable('2001:db8::1') : usable(address), unanswered: [family] }),
  };
  const [result] = await checkFrom(
    place,
    { ...target, addressFamily: family },
    {
      signal,
      resolver: place,
      limit: AbortSignal.timeout(5000),
      onFault,
    },
  );
  expect(result).toMatchObject({
    ok: null,
    excludedBy: null,
    error: expect.stringContaining('do not report') as string,
  });
});

it('does not call a port open whose name has no address', async () => {
  addMachines();
  addMonitor({ type: 'tcp', port: 5432, expect: 'closed', expectedStatus: [], target: 'gone.example.dev' });
  await look(6);
  expect(messages()).toEqual([]);
  expect(new Set(states())).toEqual(new Set(['unknown']));
});

it('leaves out a machine without IPv6, and does not say that the name has no such address', async () => {
  const place = {
    ...createPlace('00000000-0000-4000-8000-000000000001', 'atlas'),
    resolve: () => Promise.resolve({ addresses: usable(address), unanswered: [], isWithoutIpv6: true }),
  };
  const check = { ...target, addressFamily: 'ipv6' as const };
  const [result] = await checkFrom(place, check, {
    signal,
    resolver: place,
    limit: AbortSignal.timeout(5000),
    onFault,
  });
  expect(result).toMatchObject({ excludedBy: 'place', error: 'This machine has no IPv6' });
});

it('counts a monitor that was never checked as unsure', async () => {
  const { harbor } = addMachines();
  addMonitor({ machineId: harbor.id });
  expect(listUnsureMonitors(database, harbor.id, new Date(start))).toMatchObject([{ name: 'Shop' }]);
  now += second;
  await look();
  expect(listUnsureMonitors(database, harbor.id, new Date(start))).toEqual([]);
});
