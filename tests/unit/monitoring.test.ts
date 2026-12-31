import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import {
  checkResult,
  integrationState,
  machine,
  snapshot,
  trafficPeriod,
  updateState,
} from '../../src/server/database/schema';
import type { TailscaleSnapshot } from '../../src/server/integrations/tailscaleDevices';
import { saveHealthLimits } from '../../src/server/machines/healthLimits';
import { listMachines } from '../../src/server/machines/listMachines';
import { firstHealthLimits, type CheckKey, type JsonValue, type UsageSnapshot } from '../../src/shared';
import { createDatabase, prepareMachines } from '../testDatabase';

const minute = 60_000;
const day = 1440 * minute;
const usage: UsageSnapshot = {
  isUp: true,
  cpuPercent: 12.4,
  memoryUsedBytes: 50,
  memoryTotalBytes: 100,
  diskUsedBytes: 50,
  diskTotalBytes: 100,
  networks: [],
  startedAt: null,
  alerts: [],
};
const device: TailscaleSnapshot = {
  name: 'atlas',
  isOnline: true,
  lastSeenAt: null,
  keyExpiresAt: null,
  isRemoved: false,
};

let database: Database;
let machineId: string;
beforeEach(async () => {
  vi.stubEnv('FLEET_OWNER_LOGINS', 'owner@example.dev');
  database = await createDatabase();
  machineId = prepareMachines(database).addMachine({ name: 'atlas', lifecycle: 'active' }).id;
});
afterEach(() => vi.unstubAllEnvs());

const save = (integration: 'pulse' | 'tailscale', payload: object, minutesAgo = 0) => {
  const values = { payload: payload as JsonValue, fetchedAt: new Date(Date.now() - minutesAgo * minute) };
  database
    .insert(snapshot)
    .values({ machineId, integration, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
};
const read = () => {
  const [row] = listMachines(database);
  if (!row) throw new Error('The machine is missing');
  return row;
};
const reasons = () => read().reasons;
const change = (values: Partial<typeof machine.$inferInsert>) =>
  database.update(machine).set(values).where(eq(machine.id, machineId)).run();

describe('the limits', () => {
  it.each([
    [{ diskUsedBytes: 84.99 }, 'healthy', 'Online, says Pulse'],
    [{ diskUsedBytes: 85 }, 'warning', 'Disk 85% full'],
    [{ memoryUsedBytes: 94.99 }, 'healthy', 'Online, says Pulse'],
    [{ memoryUsedBytes: 95 }, 'warning', 'RAM 95% used'],
    [{ diskUsedBytes: 90, diskTotalBytes: 0 }, 'healthy', 'Online, says Pulse'],
  ])('of %o', (values, status, reason) => {
    save('pulse', { ...usage, ...values });
    expect(read()).toMatchObject({ status, reasons: [reason] });
  });

  it.each([29, 57, 58])('are reached at exactly %d percent', (diskPercent) => {
    save('pulse', { ...usage, diskUsedBytes: diskPercent });
    saveHealthLimits(database, { ...firstHealthLimits, diskPercent }, 'owner@example.dev');
    expect(reasons()).toEqual([`Disk ${diskPercent}% full`]);
  });

  it('are those of the owner', () => {
    save('pulse', { ...usage, diskUsedBytes: 60 });
    saveHealthLimits(database, { ...firstHealthLimits, diskPercent: 60 }, 'owner@example.dev');
    expect(reasons()).toEqual(['Disk 60% full']);
  });

  it('say nothing about how full it was hours ago, but the number stays with its age', () => {
    save('pulse', { ...usage, diskUsedBytes: 99 }, 60);
    expect(read()).toMatchObject({
      status: 'unknown',
      reasons: ['Only old data from Pulse'],
      usage: { isCurrent: false, diskUsedBytes: 99 },
    });
  });
});

describe('the end of a Tailscale key', () => {
  it.each([
    [15 * day, 'Online, says Tailscale'],
    [13.5 * day, 'Its Tailscale key expires in 13 days'],
    [1.5 * day, 'Its Tailscale key expires in 1 day'],
    [0.5 * day, 'Its Tailscale key expires within a day'],
    [-1, 'Its Tailscale key has expired'],
  ])('in %d milliseconds', (milliseconds, reason) => {
    save('tailscale', { ...device, keyExpiresAt: new Date(Date.now() + milliseconds).toISOString() });
    expect(reasons()).toEqual([reason]);
  });

  it('is still known while Tailscale is away, and not looked at when reading it is off', () => {
    save('tailscale', { ...device, keyExpiresAt: new Date(Date.now() + 2.5 * day).toISOString() }, 600);
    expect(reasons()).toEqual(['Its Tailscale key expires in 2 days', 'Only old data from Tailscale']);
    database.insert(integrationState).values({ integration: 'tailscale', enabled: false }).run();
    expect(reasons()).toEqual(['Reading Tailscale is switched off']);
  });
});

describe('what the checks found', () => {
  const addResult = (checkKey: CheckKey | 'from_another_version', values: Partial<typeof checkResult.$inferInsert>) =>
    database
      .insert(checkResult)
      .values({
        machineId,
        checkKey,
        status: 'changed',
        severity: 'critical',
        firstSeenAt: new Date(),
        checkedAt: new Date(),
        ...values,
      })
      .run();

  it('puts a machine at risk for a critical one, and names each area once', () => {
    save('tailscale', { ...device, isOnline: false });
    addResult('ssh_public_ports', {});
    addResult('ssh_keys', {});
    addResult('hostname', { severity: 'warning' });
    addResult('firewall_on', { status: 'ok' });
    expect(read()).toMatchObject({
      status: 'at_risk',
      isDown: true,
      reasons: ['Critical finding: SSH', 'Offline, says Tailscale', 'Finding: Hostname'],
    });
  });

  it('is still open while the check cannot run, which is a warning after a day', () => {
    save('tailscale', device);
    addResult('firewall_on', { status: 'unknown', unknownSince: new Date(Date.now() - 23 * 60 * minute) });
    expect(read().status).toBe('healthy');
    addResult('ssh_keys', {
      status: 'unknown',
      severity: 'notice',
      lastKnownStatus: 'changed',
      lastKnownSeverity: 'critical',
      unknownSince: new Date(Date.now() - 25 * 60 * minute),
    });
    expect(read()).toMatchObject({
      status: 'at_risk',
      reasons: ['Critical finding: SSH', 'Checks have not worked for over a day'],
    });
  });

  it('is not hidden when this version does not know the check', () => {
    addResult('from_another_version', { severity: 'warning' });
    expect(reasons()).toEqual(['Finding: from_another_version']);
  });

  it('is not shown on a machine that may be off and is', () => {
    change({ alwaysOn: false, hosting: 'home', kind: 'dedicated' });
    addResult('ssh_public_ports', {});
    save('tailscale', { ...device, isOnline: false, lastSeenAt: '2026-12-31T10:00:00.000Z' });
    expect(read()).toMatchObject({ status: 'offline', isDown: false });
    expect(read().lastSeen?.sortKey).toBe(Date.parse('2026-12-31T10:00:00Z'));
  });
});

describe('the traffic of this period', () => {
  const addPeriod = (startDaysAgo: number, bytesIn: number, bytesOut: number) =>
    database
      .insert(trafficPeriod)
      .values({
        machineId,
        periodStart: new Date(Date.now() - startDaysAgo * day),
        periodEnd: new Date(Date.now() - (startDaysAgo - 30) * day),
        bytesIn,
        bytesOut,
      })
      .run();

  it('counts by the method of the provider, and by the strictest one while that is unknown', () => {
    save('tailscale', device);
    change({ trafficAllowanceTb: 1 });
    addPeriod(40, 9e12, 9e12);
    addPeriod(10, 0.3e12, 0.5e12);
    expect(read()).toMatchObject({ trafficTb: 0.8, reasons: ['Traffic at 80% of its allowance'] });
    change({ trafficCounting: 'out_only' });
    expect(read()).toMatchObject({ trafficTb: 0.5, status: 'healthy' });
    change({ trafficCounting: 'larger_of_in_or_out' });
    expect(read().trafficTb).toBe(0.5);
    change({ trafficCounting: 'in_and_out', trafficAllowanceTb: null, trafficUnmetered: true });
    expect(read()).toMatchObject({ trafficTb: 0.8, status: 'healthy' });
  });
});

it('survives an answer in a form that this version does not know', () => {
  save('pulse', { cpu: 'high' });
  save('tailscale', { online: 'yes' });
  database.insert(updateState).values({ machineId, securityCount: 3, otherCount: null, checkedAt: new Date() }).run();
  expect(read()).toMatchObject({
    status: 'unknown',
    usage: null,
    updatesWaiting: { security: 3, other: null },
    lastSeen: null,
  });
});
