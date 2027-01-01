import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { machine, trafficPeriod } from '../../src/server/database/schema';
import { unknownToPulse, type PulseSnapshot } from '../../src/server/integrations/pulse';
import { addTraffic } from '../../src/server/traffic/addTraffic';
import { findCountedInterfaces } from '../../src/server/traffic/countedInterfaces';
import { findPeriod } from '../../src/server/traffic/findPeriod';
import { createDatabase, prepareMachines } from '../testDatabase';

const day = (text: string) => new Date(`${text}T00:00:00Z`);

describe('the billing period', () => {
  it.each([
    ['2027-01-30T12:00:00', 31, '2026-12-31', '2027-01-31'],
    ['2027-01-31T00:00:00', 31, '2027-01-31', '2027-02-28'],
    ['2027-02-28T00:00:00', 31, '2027-02-28', '2027-03-31'],
    ['2027-03-30T23:59:59', 31, '2027-02-28', '2027-03-31'],
    ['2028-02-29T08:00:00', 30, '2028-02-29', '2028-03-30'],
    ['2027-04-30T08:00:00', 31, '2027-04-30', '2027-05-31'],
    ['2027-01-04T08:00:00', 5, '2026-12-05', '2027-01-05'],
    ['2027-01-05T00:00:00', 5, '2027-01-05', '2027-02-05'],
    ['2026-12-31T23:59:59', null, '2026-12-01', '2027-01-01'],
  ])('of %s with the reset day %s is %s to %s', (moment, resetDay, start, end) => {
    expect(findPeriod(new Date(`${moment}Z`), resetDay)).toEqual({ start: day(start), end: day(end) });
  });
});

const card = (name: string, addresses: string[], receivedBytes = 0, sentBytes = 0) => ({
  name,
  addresses,
  receivedBytes,
  sentBytes,
});
const countedNames = (
  networks: PulseSnapshot['networks'],
  hosting: 'provider' | 'home' = 'provider',
  gatewayInterface: string | null = 'eth0',
) => findCountedInterfaces({ networks, gatewayInterface }, hosting).map(({ name }) => name);

describe('the interfaces that count', () => {
  it('are those with a public address, once however many addresses they have', () => {
    const networks = [
      card('lo', ['127.0.0.1']),
      card('eth0', ['203.0.113.7', '203.0.113.8', '2001:db8::7']),
      card('eth1', ['10.0.0.4']),
      card('tailscale0', ['100.64.0.9']),
      card('docker0', ['172.17.0.1']),
      card('br-0a1b2c', ['203.0.113.99']),
    ];
    expect(countedNames(networks)).toEqual(['eth0']);
    expect(countedNames([...networks, card('eth0', ['203.0.113.7'])])).toEqual(['eth0']);
  });

  it('leave out a VLAN whose traffic its card has counted already', () => {
    expect(countedNames([card('eth0', ['203.0.113.7']), card('eth0.100', ['203.0.113.8'])])).toEqual(['eth0']);
    expect(countedNames([card('eth0', []), card('eth0.100', ['203.0.113.8'])])).toEqual(['eth0.100']);
  });

  it('are the way to the internet when the provider translates the public address', () => {
    expect(countedNames([card('eth0', ['10.0.0.4']), card('eth1', ['10.1.0.4'])])).toEqual(['eth0']);
    expect(countedNames([card('tailscale0', ['100.64.0.9'])], 'provider', 'tailscale0')).toEqual([]);
  });

  it('are none at home', () => {
    expect(countedNames([card('eth0', ['2001:db8::7'])], 'home')).toEqual([]);
  });
});

describe('counting the traffic', () => {
  let database: Database;
  let machineId: string;
  beforeEach(async () => {
    database = await createDatabase();
    machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' }).id;
  });

  const booted = '2027-01-01T00:00:00Z';
  const reportCards = (at: string, networks: PulseSnapshot['networks'], isSameSource = true, startedAt = booted) => {
    const snapshot = { ...unknownToPulse, isUp: true, networks, reportedAt: new Date(at).toISOString(), startedAt };
    database.transaction((transaction) => addTraffic(transaction, { machineId, snapshot, isSameSource }));
  };
  const report = (
    at: string,
    [receivedBytes, sentBytes]: [number, number],
    { startedAt = booted, isSameSource = true, name = 'eth0' } = {},
  ) => {
    const cards = [card(name, ['203.0.113.7', '203.0.113.8'], receivedBytes, sentBytes)];
    reportCards(at, cards, isSameSource, startedAt);
  };
  const periods = () =>
    database
      .select()
      .from(trafficPeriod)
      .orderBy(trafficPeriod.periodStart)
      .all()
      .map(({ bytesIn, bytesOut, complete }) => [bytesIn, bytesOut, complete]);

  it('starts with the first report, adds what came since, and says that the first period is incomplete', () => {
    report('2027-01-10T12:00:00Z', [5000, 700], { isSameSource: false });
    expect(periods()).toEqual([[0, 0, false]]);
    report('2027-01-10T12:00:30Z', [5100, 720]);
    report('2027-01-10T12:01:00Z', [5300, 800]);
    expect(periods()).toEqual([[300, 100, false]]);
  });

  it('counts a report that Pulse repeats only once', () => {
    report('2027-01-10T12:00:00Z', [1000, 0]);
    report('2027-01-10T12:00:30Z', [1500, 0]);
    report('2027-01-10T12:00:30Z', [1500, 0]);
    expect(periods()).toEqual([[500, 0, false]]);
  });

  it('counts from zero after a restart, also when a counter is already higher than before', () => {
    report('2027-01-10T12:00:00Z', [1000, 900]);
    report('2027-01-10T12:02:00Z', [40, 30], { startedAt: '2027-01-10T12:01:30Z' });
    expect(periods()).toEqual([[40, 30, false]]);
    report('2027-01-10T14:00:00Z', [9000, 5000], { startedAt: '2027-01-10T12:04:00Z' });
    expect(periods()).toEqual([[9040, 5030, false]]);
  });

  it('counts both directions from zero when one counter went down', () => {
    report('2027-01-10T12:00:00Z', [1000, 100]);
    report('2027-01-10T12:00:30Z', [50, 400]);
    expect(periods()).toEqual([[50, 400, false]]);
  });

  /** Reports up to the end of January, so that February is the first period that was seen from its start. */
  const reachFebruary = () => {
    report(day('2027-01-31').toISOString(), [1000, 1000]);
    report(new Date(+day('2027-02-01') - 20_000).toISOString(), [2000, 2000]);
    report(new Date(+day('2027-02-01') + 10_000).toISOString(), [2010, 2020]);
  };

  it('begins a new period, which is complete when nothing was missed', () => {
    reachFebruary();
    expect(periods()).toEqual([
      [1000, 1000, false],
      [10, 20, true],
    ]);
  });

  it('keeps a period complete over a normal restart, and not over one with much unseen before it', () => {
    reachFebruary();
    report('2027-02-10T12:00:00Z', [3000, 3000]);
    report('2027-02-10T12:02:00Z', [10, 10], { startedAt: '2027-02-10T12:01:00Z' });
    expect(periods().at(-1)?.[2]).toBe(true);
    report('2027-02-11T12:00:00Z', [10, 10], { startedAt: '2027-02-11T11:59:00Z' });
    expect(periods().at(-1)?.[2]).toBe(false);
  });

  it('stays complete when only Pulse or Fleet was away, because the counters went on', () => {
    reachFebruary();
    report('2027-02-20T12:00:00Z', [1_000_000, 5000]);
    expect(periods().at(-1)).toEqual([998_000, 5000 - 2000, true]);
  });

  it('marks both periods incomplete when nobody saw the change from one to the other', () => {
    reachFebruary();
    report('2027-03-05T12:00:00Z', [9000, 9000]);
    expect(periods().map(([, , complete]) => complete)).toEqual([false, false, false]);
    expect(periods().at(-1)).toEqual([9000 - 2010, 9000 - 2020, false]);
  });

  it('keeps what was counted when the owner enters the reset day, with one running period', () => {
    report('2027-01-20T12:00:00Z', [1000, 1000]);
    report('2027-01-20T12:00:30Z', [1500, 1700]);
    database.update(machine).set({ trafficResetDay: 15 }).where(eq(machine.id, machineId)).run();
    report('2027-01-20T12:01:00Z', [1600, 1700]);
    expect(periods()).toEqual([[600, 700, false]]);
    expect(database.select().from(trafficPeriod).get()?.periodStart).toEqual(day('2027-01-15'));
  });

  it('does not take the counters of another machine for its own', () => {
    report('2027-01-10T12:00:00Z', [1000, 1000]);
    report('2027-01-10T12:00:30Z', [90_000, 90_000], { isSameSource: false });
    expect(periods()).toEqual([[0, 0, false]]);
  });

  it('forgets the counters of another machine even when the first report has no card that counts', () => {
    report('2027-01-10T12:00:00Z', [1000, 1000]);
    reportCards('2027-01-10T12:00:30Z', [], false);
    report('2027-01-10T12:01:00Z', [9_000_000, 9_000_000]);
    expect(periods()).toEqual([[0, 0, false]]);
  });

  it('does not put what a card did while it was away into the period in which it comes back', () => {
    reachFebruary();
    const first = card('eth0', ['203.0.113.7'], 2010, 2020);
    reportCards('2027-02-19T23:59:30Z', [first, card('eth1', ['203.0.113.9'], 1000, 1000)]);
    reportCards('2027-02-28T12:00:00Z', [first]);
    reportCards('2027-03-02T12:00:00Z', [first]);
    reportCards('2027-03-02T12:00:30Z', [first, card('eth1', ['203.0.113.9'], 900_000, 900_000)]);
    expect(periods().at(-1)).toEqual([0, 0, false]);
  });

  it('puts two periods together when a later reset day makes them one', () => {
    database.update(machine).set({ trafficResetDay: 28 }).where(eq(machine.id, machineId)).run();
    report('2027-03-01T12:00:00Z', [0, 0]);
    report('2027-03-27T12:00:00Z', [1000, 1000]);
    report(new Date(+day('2027-03-28') + 60_000).toISOString(), [1000, 1000]);
    report('2027-03-29T12:00:00Z', [5000, 5000]);
    expect(periods().map(([bytesIn]) => bytesIn)).toEqual([1000, 4000]);
    database.update(machine).set({ trafficResetDay: 31 }).where(eq(machine.id, machineId)).run();
    report('2027-03-29T12:00:30Z', [5000, 5000]);
    expect(periods()).toEqual([[5000, 5000, false]]);
  });

  it('counts a card that got another name at a restart from zero', () => {
    report('2027-01-10T12:00:00Z', [1000, 1000]);
    report('2027-01-10T12:02:00Z', [70, 80], { startedAt: '2027-01-10T12:01:00Z', name: 'ens3' });
    expect(periods()).toEqual([[70, 80, false]]);
  });
});
