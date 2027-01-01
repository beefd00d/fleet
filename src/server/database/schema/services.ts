import { index, integer, real, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';
import { serviceSources, serviceTypes } from '../../../shared/values';
import { allowedValues, baseColumns, json, timestamp } from './columns';
import { machine, machineReference } from './machines';

/** A cache of what the integrations report, rebuilt from polls. */
export const service = sqliteTable(
  'service',
  {
    ...baseColumns(),
    machineId: machineReference(),
    source: text({ enum: serviceSources }).notNull(),
    externalId: text().notNull(),
    name: text().notNull(),
    // What Dokploy calls its containers and Compose projects. `name` is only what the owner sees.
    appName: text(),
    // Which server of Dokploy it runs on, and when Dokploy was asked. Null is Dokploy's own, once `placed_at` is set.
    dokployServerId: text(),
    placedAt: timestamp(),
    type: text({ enum: serviceTypes }).notNull(),
    project: text(),
    environment: text(),
    lastDeployStatus: text(),
    runningState: text(),
    containerCount: integer(),
    cpuPercent: real(),
    ramMb: integer(),
    domains: json<string[]>()
      .notNull()
      .$defaultFn(() => []),
    domainsReadAt: timestamp(),
    dokployUrl: text(),
    lastDeployedAt: timestamp(),
    lastSeenAt: timestamp().notNull(),
  },
  (table) => [
    allowedValues('service_source_allowed', table.source, serviceSources),
    allowedValues('service_type_allowed', table.type, serviceTypes),
    // Container ids are only unique on their own machine.
    uniqueIndex('service_unique').on(table.machineId, table.source, table.externalId),
  ],
);

export const logIgnoreRule = sqliteTable(
  'log_ignore_rule',
  {
    ...baseColumns(),
    pattern: text().notNull(),
    // Null means every machine.
    machineId: text().references(() => machine.id, { onDelete: 'cascade' }),
    // The service's name, not a reference: `service` is a cache and its rows come and go.
    service: text(),
    note: text(),
  },
  (table) => [index('log_ignore_rule_machine_index').on(table.machineId)],
);
