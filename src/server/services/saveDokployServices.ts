import { and, asc, eq, isNotNull, isNull, ne, or } from 'drizzle-orm';
import { z } from 'zod';
import type { ServiceType } from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { integrationLink, integrationState, machine, service } from '../database/schema';
import type { DokployService, DokployServiceKind, DokployServicePlace, ListedServer } from '../integrations/dokploy';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

/** Its key in `integration_state`, `integration_link` and `discovered_item`. */
export const dokployKey = 'dokploy';
/** Why the poll does nothing, as it is kept in `integration_state`. */
export const notConnectedProblem = 'Dokploy is not connected to Fleet';
const readingKey = 'dokploy_reading';

const elsewhereSchema = z.object({
  id: z.string(),
  serverId: z.string().nullable(),
  /** Null for the server of Dokploy itself, and for one that Dokploy did not list. */
  serverName: z.string().nullable(),
  askedAt: z.iso.datetime(),
});
const readingSchema = z.object({
  /** How much of the list Fleet could not read. */
  unreadable: z.number(),
  /** Services of which Fleet does not know yet where they run. */
  waiting: z.number(),
  /** Services on a server that is no machine in Fleet. One that was on a machine before keeps its row, for what points at it, and no page shows it. */
  elsewhere: z.array(elsewhereSchema),
});
export type DokployReading = z.infer<typeof readingSchema>;

/** What the last reading could not turn into services of machines. Null before the first one. */
export const readDokployReading = (database: Reader) => readSavedSetting(database, readingKey, readingSchema);

const isOfDokploy = eq(service.source, 'dokploy');

const typeOf = (kind: DokployServiceKind): ServiceType =>
  kind === 'application' || kind === 'compose' ? kind : 'database';

/** The page of the service in Dokploy 0.32. */
const panelLink = (panelAddress: string | null, { id, project, environment }: DokployService) =>
  panelAddress && `${panelAddress}/project/${project.id}?environmentId=${environment.id}&service=${id}`;

/** The machine of each server of Dokploy. Null is Dokploy's own server, which is the central machine. */
function readMachinesOfServers(database: Reader): Map<string | null, string> {
  const links = database.select().from(integrationLink).where(eq(integrationLink.integration, dokployKey)).all();
  const central = database.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get();
  return new Map<string | null, string>([
    ...links.map(({ externalId, machineId }) => [externalId, machineId] as const),
    ...(central ? [[null, central.id] as const] : []),
  ]);
}

type ServiceRow = typeof service.$inferSelect;
type HiddenService = Pick<DokployReading['elsewhere'][number], 'id' | 'serverId' | 'serverName'>;

/**
 * The services in Dokploy on no machine that Fleet knows, which no page lists. Besides those of the last reading also each whose server was
 * unlinked or linked to another machine since.
 */
export function listHiddenServices(database: Reader): HiddenService[] {
  const found = readDokployReading(database)?.elsewhere ?? [];
  const known = new Set(found.map(({ id }) => id));
  // Asked as one question, because the dashboard needs it with each load and there are nearly never any. See `readMachinesOfServers`.
  const moved = database
    .select({ id: service.externalId, serverId: service.dokployServerId })
    .from(service)
    .innerJoin(machine, eq(machine.id, service.machineId))
    .leftJoin(
      integrationLink,
      and(eq(integrationLink.integration, dokployKey), eq(integrationLink.externalId, service.dokployServerId)),
    )
    .where(
      and(
        isOfDokploy,
        isNotNull(service.placedAt),
        or(
          and(isNull(service.dokployServerId), eq(machine.isCentral, false)),
          and(
            isNotNull(service.dokployServerId),
            or(isNull(integrationLink.machineId), ne(integrationLink.machineId, service.machineId)),
          ),
        ),
      ),
    )
    .all()
    .filter(({ id }) => !known.has(id))
    .map((row) => ({ ...row, serverName: 'a server whose link was changed' }));
  return [...found, ...moved];
}

/**
 * The services in Dokploy that run on a machine of Fleet as far as it knows. Use this in place of a question to the table, which also has
 * the hidden ones, and all of them after the keys were removed. With `deployStatus` only those whose last deployment ended so.
 */
export function listDokployServices(database: Reader, deployStatus?: string): ServiceRow[] {
  const state = database
    .select({ problem: integrationState.problem })
    .from(integrationState)
    .where(eq(integrationState.integration, dokployKey))
    .get();
  if (state?.problem === notConnectedProblem) return [];
  const rows = database
    .select()
    .from(service)
    .where(and(isOfDokploy, deployStatus === undefined ? undefined : eq(service.lastDeployStatus, deployStatus)))
    .orderBy(asc(service.name))
    .all();
  if (rows.length === 0) return [];
  const hidden = new Set(listHiddenServices(database).map(({ id }) => id));
  return rows.filter(({ externalId }) => !hidden.has(externalId));
}

/** So that nothing uses the saved services from the moment the keys are removed, also when the poll is switched off. */
export const saveNotConnected = (database: Pick<Database, 'update'>) =>
  database
    .update(integrationState)
    .set({ problem: notConnectedProblem })
    .where(eq(integrationState.integration, dokployKey))
    .run();

const describeListed = (listed: DokployService, panelAddress: string | null, seenAt: Date) => ({
  name: listed.name,
  type: typeOf(listed.kind),
  project: listed.project.name,
  environment: listed.environment.name,
  lastDeployStatus: listed.deployStatus,
  dokployUrl: panelLink(panelAddress, listed),
  lastSeenAt: seenAt,
});

interface Listed {
  services: DokployService[];
  unreadable: number;
  panelAddress: string | null;
  servers: ListedServer[];
  seenAt: Date;
}

/**
 * Brings the rows up to date with the list of all services. Rows are changed in place, because monitors and DNS records point at them.
 * Gives the services that Dokploy has to be asked about, the new ones first and then those that were asked the longest ago.
 */
export function saveDokployList(
  transaction: Transaction,
  { services, unreadable, panelAddress, servers, seenAt }: Listed,
  askedBefore: Date,
): { unknown: DokployService[]; old: DokployService[] } {
  const listed = new Map(services.map((one) => [one.id, one]));
  const machines = readMachinesOfServers(transaction);
  const before = readDokployReading(transaction);
  const elsewhere = new Map(
    (before?.elsewhere ?? [])
      // Once its server is a machine in Fleet, one without a row is asked for as a new one.
      .filter(({ id, serverId }) => (listed.has(id) || unreadable > 0) && !machines.has(serverId))
      .map((one) => [one.id, one]),
  );
  const askedAt = new Map([...elsewhere.values()].map((one) => [one.id, new Date(one.askedAt)]));

  for (const row of transaction.select().from(service).where(isOfDokploy).all()) {
    const current = listed.get(row.externalId);
    const isThis = eq(service.id, row.id);
    // With a part missing in the list, nobody knows whether the service is gone.
    if (!current && unreadable === 0) {
      transaction.delete(service).where(isThis).run();
      continue;
    }
    const machineId = machines.get(row.dokployServerId);
    const placedAt = row.placedAt ?? row.createdAt;
    if (!machineId) {
      elsewhere.set(row.externalId, {
        id: row.externalId,
        serverId: row.dokployServerId,
        serverName: null,
        askedAt: placedAt.toISOString(),
      });
    } else {
      const values = current ? describeListed(current, panelAddress, seenAt) : {};
      transaction
        .update(service)
        .set({ ...values, machineId })
        .where(isThis)
        .run();
    }
    askedAt.set(row.externalId, placedAt);
  }

  const nameOf = new Map(servers.map(({ serverId, name }) => [serverId, name]));
  const unknown = services.filter(({ id }) => !askedAt.has(id));
  writeSavedSetting(transaction, readingKey, {
    unreadable,
    waiting: unknown.length,
    elsewhere: [...elsewhere.values()].map((one) => ({
      ...one,
      serverName: one.serverId === null ? null : (nameOf.get(one.serverId) ?? one.serverName),
    })),
  } satisfies DokployReading);
  const timeOf = ({ id }: DokployService) => askedAt.get(id)?.getTime() ?? 0;
  return {
    unknown,
    old: services
      .filter((one) => askedAt.has(one.id) && timeOf(one) <= askedBefore.getTime())
      .toSorted((first, second) => timeOf(first) - timeOf(second)),
  };
}

interface Placed {
  listed: DokployService;
  place: DokployServicePlace;
  panelAddress: string | null;
  servers: ListedServer[];
  askedAt: Date;
}

/** Saves where a service runs, and with which names. */
export function saveDokployPlace(transaction: Transaction, { listed, place, panelAddress, servers, askedAt }: Placed) {
  const isThis = and(isOfDokploy, eq(service.externalId, listed.id));
  const known = transaction.select({ id: service.id }).from(service).where(isThis).get();
  const reading = readDokployReading(transaction) ?? { unreadable: 0, waiting: 0, elsewhere: [] };
  const others = reading.elsewhere.filter(({ id }) => id !== listed.id);
  const wasUnknown = !known && others.length === reading.elsewhere.length;
  const waiting = Math.max(0, reading.waiting - Number(wasUnknown));
  const machineId = readMachinesOfServers(transaction).get(place.serverId);
  const values = {
    ...describeListed(listed, panelAddress, askedAt),
    appName: place.appName,
    dokployServerId: place.serverId,
    placedAt: askedAt,
    domains: [...new Set(place.domains.map(({ host }) => host.toLowerCase()))],
    domainsReadAt: askedAt,
    lastDeployedAt: place.lastDeployedAt ? new Date(place.lastDeployedAt) : null,
  };
  if (!machineId) {
    // All of it, because after a new link the row counts as read at this time.
    transaction.update(service).set(values).where(isThis).run();
    const serverName = servers.find(({ serverId }) => serverId === place.serverId)?.name ?? null;
    const entry = { id: listed.id, serverId: place.serverId, serverName, askedAt: askedAt.toISOString() };
    writeSavedSetting(transaction, readingKey, { ...reading, waiting, elsewhere: [...others, entry] });
    return;
  }
  if (known)
    transaction
      .update(service)
      .set({ ...values, machineId })
      .where(isThis)
      .run();
  else
    transaction
      .insert(service)
      .values({ ...values, machineId, source: 'dokploy', externalId: listed.id })
      .run();
  if (wasUnknown || others.length !== reading.elsewhere.length) {
    writeSavedSetting(transaction, readingKey, { ...reading, waiting, elsewhere: others });
  }
}
