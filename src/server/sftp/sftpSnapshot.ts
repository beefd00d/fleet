import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { sftpSnapshotSchema, type SftpSnapshot } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { sftpEndpoint, snapshot } from '../database/schema';

const sftpKey = 'sftp';

export type SftpEndpoint = typeof sftpEndpoint.$inferSelect;

export const readSftpEndpoint = (database: Reader, machineId: string) =>
  database.select().from(sftpEndpoint).where(eq(sftpEndpoint.machineId, machineId)).get();

const isOfStorage = (machineId: string) => and(eq(snapshot.machineId, machineId), eq(snapshot.integration, sftpKey));

/** For a login that was just entered. */
export const emptySftpSnapshot = (mark: string = randomUUID()): SftpSnapshot => ({
  mark,
  shownHostKey: null,
  address: null,
  lastLogin: null,
  problem: null,
  foundFolders: [],
  space: null,
  folderProblems: [],
  foldersWithClosedParts: [],
  foldersReadAt: null,
  spaceReadAt: null,
});

export function readSftpSnapshot(database: Reader, machineId: string): SftpSnapshot | null {
  const row = database.select().from(snapshot).where(isOfStorage(machineId)).get();
  if (!row) return null;
  // One that cannot be read is as good as none was. Its ID stays, so that the next look can save a new one.
  return sftpSnapshotSchema.safeParse(row.payload).data ?? emptySftpSnapshot(row.id);
}

export function saveSftpSnapshot(transaction: Pick<Transaction, 'insert'>, machineId: string, payload: SftpSnapshot) {
  const values = { payload, fetchedAt: new Date() };
  transaction
    .insert(snapshot)
    .values({ machineId, integration: sftpKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

export const forgetSftpSnapshot = (transaction: Transaction, machineId: string) =>
  transaction.delete(snapshot).where(isOfStorage(machineId)).run();
