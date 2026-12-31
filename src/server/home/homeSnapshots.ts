import { and, eq, notInArray } from 'drizzle-orm';
import type { z } from 'zod';
import {
  homePortsCheckKey,
  homePortsSnapshotSchema,
  networkSnapshotSchema,
  type HomePortsSnapshot,
  type JsonValue,
  type NetworkSnapshot,
} from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { checkResult, expectedState, snapshot } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { requestTask } from '../schedules/schedules';

/** The names in the table `snapshot`. The first is a service in `monitoringServices` too. */
export const networkKey = 'network';
export const homePortsKey = 'home_ports';

function readPayload<Data>(database: Reader, machineId: string, integration: string, schema: z.ZodType<Data>) {
  const row = database
    .select({ payload: snapshot.payload, fetchedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, integration)))
    .get();
  const { data } = schema.safeParse(row?.payload);
  return row && data !== undefined ? { data, fetchedAt: row.fetchedAt } : null;
}

export const readNetworkSnapshot = (database: Reader, machineId: string) =>
  readPayload(database, machineId, networkKey, networkSnapshotSchema);
export const readHomePorts = (database: Reader, machineId: string) =>
  readPayload(database, machineId, homePortsKey, homePortsSnapshotSchema);

export function saveHomeSnapshot(
  transaction: Pick<Transaction, 'insert'>,
  machineId: string,
  saved:
    | { integration: typeof networkKey; payload: NetworkSnapshot }
    | { integration: typeof homePortsKey; payload: HomePortsSnapshot },
  fetchedAt: Date,
) {
  // Every field is JSON already.
  const values = { payload: saved.payload as unknown as JsonValue, fetchedAt };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: saved.integration, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** When a machine is no gateway of this home any more. What was found and accepted there says nothing about another home. */
export function forgetHome(transaction: Transaction, machineId: string) {
  transaction
    .delete(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, homePortsKey)))
    .run();
  for (const table of [checkResult, expectedState]) {
    transaction
      .delete(table)
      .where(and(eq(table.machineId, machineId), eq(table.checkKey, homePortsCheckKey)))
      .run();
  }
}

/** When a machine becomes the gateway of a home. Both are asked soon. */
export function startWatchingHome(transaction: Transaction, machineId: string, actor: string) {
  forgetHome(transaction, machineId);
  requestTask(transaction, { taskKey: 'home_ports_check', machineId: null, actor });
  requestTask(transaction, { taskKey: 'network_read', machineId: null, actor });
}

/** A machine that joined the tailnet is watched there, and what this said about it last would soon only be old. */
export const forgetOthers = (transaction: Pick<Transaction, 'delete'>, watched: string[]) =>
  transaction
    .delete(snapshot)
    .where(and(eq(snapshot.integration, networkKey), notInArray(snapshot.machineId, watched)))
    .run();

/** For the page of a machine that Fleet asks over the network. Null before the first look. */
export function describeNetworkCheck(database: Reader, machineId: string) {
  const found = readNetworkSnapshot(database, machineId);
  if (!found) return null;
  const { address: _address, locationId: _locationId, lastUpAt, ...shown } = found.data;
  return { ...shown, lastUpAt: lastUpAt && formatMoment(new Date(lastUpAt)), readAt: formatMoment(found.fetchedAt) };
}

/** For the page of a home gateway. Null before the first look. */
export function describeHomePorts(database: Reader, machineId: string) {
  const found = readHomePorts(database, machineId);
  if (!found) return null;
  const { openPorts, askedPorts, checkedAt, problem } = found.data;
  return {
    openPorts: openPorts.map(({ port, firstSeenAt }) => ({ port, since: formatMoment(new Date(firstSeenAt)) })),
    askedPorts,
    checkedAt: checkedAt && formatMoment(new Date(checkedAt)),
    problem,
  };
}
