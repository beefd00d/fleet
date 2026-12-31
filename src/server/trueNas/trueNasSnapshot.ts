import { and, desc, eq, notInArray } from 'drizzle-orm';
import { trueNasRoleCode, trueNasSnapshotSchema, type JsonValue, type TrueNasSnapshot } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { machine, machineAddress, role, snapshot } from '../database/schema';

/** In `snapshot`, `integration_state` and `monitoringServices`. */
export const trueNasKey = 'truenas';

/** The TrueNAS systems that the owner uses. Fleet logs in to none of them, so they are not among `listCheckedMachines`. */
export const listTrueNasMachines = (database: Reader) =>
  database
    .select({ id: machine.id, name: machine.name, hosting: machine.hosting })
    .from(machine)
    .innerJoin(role, eq(machine.primaryRoleId, role.id))
    .where(and(eq(machine.lifecycle, 'active'), eq(role.code, trueNasRoleCode)))
    .all();

/** Those that Fleet has a key for. Saving the key makes the row. */
export const listTrueNasWithKey = (database: Reader) =>
  listTrueNasMachines(database).filter(({ id }) => readTrueNasSnapshot(database, id) !== null);

/** Machines with a key that are no TrueNAS systems in use any more. */
export function listFormerTrueNas(database: Reader) {
  const current = listTrueNasMachines(database).map(({ id }) => id);
  return database
    .select({ id: snapshot.machineId })
    .from(snapshot)
    .where(and(eq(snapshot.integration, trueNasKey), notInArray(snapshot.machineId, current)))
    .all();
}

/** Where Fleet can ask it. Its containers have no IPv6. */
export const listTrueNasAddresses = (database: Reader, machineId: string): string[] =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.status, 'active'),
        eq(machineAddress.family, 'ipv4'),
      ),
    )
    .orderBy(desc(machineAddress.isPrimary))
    .all()
    .map(({ address }) => address);

/** `readAt` is the time of the last good answer. Without `data` it says nothing. */
export function readTrueNasSnapshot(database: Reader, machineId: string): (TrueNasSnapshot & { readAt: Date }) | null {
  const row = database
    .select({ payload: snapshot.payload, fetchedAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(and(eq(snapshot.machineId, machineId), eq(snapshot.integration, trueNasKey)))
    .get();
  if (!row) return null;
  const { data } = trueNasSnapshotSchema.safeParse(row.payload);
  return { data: null, problem: null, ...data, readAt: row.fetchedAt };
}

export function saveTrueNasSnapshot(
  transaction: Pick<Transaction, 'insert'>,
  machineId: string,
  { data, problem }: TrueNasSnapshot,
  readAt: Date,
) {
  // Every field is JSON already.
  const values = { payload: { data, problem } as unknown as JsonValue, fetchedAt: readAt };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: trueNasKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}
