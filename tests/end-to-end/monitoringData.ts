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
import { saveItems } from '../../src/server/matching/saveItems';
import type { ExternalItem, JsonValue, UsageSnapshot } from '../../src/shared';

const minute = 60_000;
const day = 1440 * minute;
const gigabyte = 1024 ** 3;

/** What every service and check can say, for each machine, as if it was read some minutes ago. */
export function addMonitoring(database: Database, minutesAgo = 0) {
  const fetchedAt = new Date(Date.now() - minutesAgo * minute);
  const machines = database.select({ id: machine.id, name: machine.name }).from(machine).all();
  machines.forEach(({ id: machineId, name }, index) => {
    const isOnline = index % 25 !== 3;
    const usage: UsageSnapshot = {
      isUp: isOnline,
      cpuPercent: index % 100,
      memoryUsedBytes: 3.1 * gigabyte,
      memoryTotalBytes: 7.8 * gigabyte,
      diskUsedBytes: (index % 10 === 0 ? 70 : 41) * gigabyte,
      diskTotalBytes: 80 * gigabyte,
      networks: [],
      startedAt: null,
      alerts: [],
    };
    const device: TailscaleSnapshot = {
      name: name ?? 'unnamed',
      isOnline,
      lastSeenAt: isOnline ? null : new Date(fetchedAt.getTime() - 60 * minute).toISOString(),
      keyExpiresAt: null,
      isRemoved: false,
    };
    database
      .insert(snapshot)
      .values([
        { machineId, integration: 'pulse', payload: usage as unknown as JsonValue, fetchedAt },
        { machineId, integration: 'tailscale', payload: device, fetchedAt },
      ])
      .run();
    database
      .insert(checkResult)
      .values(
        (['ssh_public_ports', 'ssh_keys', 'firewall_on', 'hostname'] as const).map((checkKey) => ({
          machineId,
          checkKey,
          status: index % 20 === 5 ? ('changed' as const) : ('ok' as const),
          severity: checkKey === 'hostname' ? ('warning' as const) : ('critical' as const),
          firstSeenAt: fetchedAt,
          checkedAt: fetchedAt,
        })),
      )
      .run();
    database
      .insert(trafficPeriod)
      .values({
        machineId,
        periodStart: new Date(Date.now() - 10 * day),
        periodEnd: new Date(Date.now() + 20 * day),
        bytesIn: 0.4e12,
        bytesOut: 0.7e12,
      })
      .run();
    database
      .insert(updateState)
      .values({ machineId, securityCount: 2, otherCount: 11, listsRefreshedAt: fetchedAt, checkedAt: fetchedAt })
      .run();
  });
  addPollState(database, minutesAgo);
}

export function addPollState(database: Database, minutesAgo = 0, problem: string | null = null) {
  database
    .insert(integrationState)
    .values(
      ['pulse', 'tailscale'].map((integration) => ({
        integration,
        lastAttemptAt: new Date(),
        lastSuccessAt: new Date(Date.now() - minutesAgo * minute),
        problem,
      })),
    )
    .run();
}

const device = (externalId: string, name: string, address: string, system: string): ExternalItem => ({
  externalId,
  name,
  addresses: [address],
  details: { 'Full name': `${name}.example-tailnet.ts.net`, System: system, 'Last seen': '2026-12-30T20:15:00Z' },
});

/** One device that can be a machine after a new installation, and two that Fleet knows nothing about. */
export const addDevices = (database: Database) =>
  database.transaction((transaction) =>
    saveItems(transaction, {
      integration: 'tailscale',
      items: [
        device('nExample5CNTRL', 'machine-01-1', '100.64.0.21', 'linux'),
        device('nExample6CNTRL', 'basalt', '100.64.0.22', 'linux'),
        device('nExample7CNTRL', 'phone-of-sam', '100.64.0.23', 'iOS'),
      ],
      seenAt: new Date(),
    }),
  );
