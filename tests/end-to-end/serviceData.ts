import { eq } from 'drizzle-orm';
import type { Database } from '../../src/server/database/connection';
import { integrationLink, integrationState, machine, service, setting } from '../../src/server/database/schema';
import { saveContainers } from '../../src/server/services/containerReadings';

const megabyte = 1024 ** 2;

/** On each machine in use as many services of Dokploy, which all say that they are deployed. Every fourth one does not run. */
export function addServices(database: Database, perMachine: number) {
  const now = new Date();
  const machines = database.select().from(machine).where(eq(machine.lifecycle, 'active')).all();
  database.transaction((transaction) => {
    for (const { id: machineId, name } of machines) {
      const serverId = `server-${name}`;
      transaction
        .insert(integrationLink)
        .values({ machineId, integration: 'dokploy', externalId: serverId, matchMethod: 'manual' })
        .run();
      const appNames = Array.from({ length: perMachine }, (_, index) => `${name}-app-${index + 1}`);
      transaction
        .insert(service)
        .values(
          appNames.map((appName, index) => ({
            machineId,
            source: 'dokploy' as const,
            externalId: appName,
            name: appName,
            appName,
            type: 'application' as const,
            project: index % 2 === 0 ? 'shop' : 'blog',
            environment: 'production',
            lastDeployStatus: 'done',
            dokployServerId: serverId,
            placedAt: now,
            domains: [`${appName}.example.dev`],
            lastSeenAt: now,
          })),
        )
        .run();
      const container = { project: null, swarmService: null, cpuPercent: 0.5, memoryBytes: 64 * megabyte };
      saveContainers(transaction, machineId, {
        seenAt: now.toISOString(),
        isComplete: true,
        containers: [
          ...appNames.map((swarmService, index) => ({
            ...container,
            name: `${swarmService}.1.example`,
            swarmService,
            isRunning: index % 4 !== 3,
          })),
          { ...container, name: `${name}-by-hand`, isRunning: true },
        ],
      });
    }
    transaction
      .insert(integrationState)
      .values({ integration: 'dokploy', lastAttemptAt: now, lastSuccessAt: now })
      .run();
    transaction
      .insert(setting)
      .values({ key: 'dokploy_reading', value: { unreadable: 0, waiting: 0, elsewhere: [] } })
      .run();
  });
}
