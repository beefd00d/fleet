import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inArray } from 'drizzle-orm';
import type { z } from 'zod';
import {
  dokployKeysSchema,
  loginSchema,
  temporaryKeySchema,
  type DokployKeys,
  type Login,
  type TemporaryKey,
} from '../../shared';
import type { Database } from '../database/connection';
import { job } from '../database/schema';
import { queuedLoginsDirectoryIn } from '../settings';
import { readSealedFile, writeSealedFile } from './sealedFile';

/** The settings that say where secrets are and what opens them. */
export interface SecretSettings {
  FLEET_DATA_DIRECTORY: string;
  FLEET_SECRET_KEY?: string | undefined;
}

type JobStatus = (typeof job.$inferSelect)['status'];

/** One time that a job runs. "Run again" keeps the ID of the job and changes the time. */
export type JobRun = Pick<typeof job.$inferSelect, 'id' | 'queuedAt'>;

/** Of one run, so that the end of the last one can never erase the login of the next. */
const nameOf = ({ id, queuedAt }: JobRun) => `${id}.${queuedAt?.getTime() ?? 0}`;
const fileOf = ({ FLEET_DATA_DIRECTORY }: Pick<SecretSettings, 'FLEET_DATA_DIRECTORY'>, run: JobRun) =>
  join(queuedLoginsDirectoryIn(FLEET_DATA_DIRECTORY), nameOf(run));

/** What a job can be given that must never be in the database. */
export type QueuedSecret = Login | TemporaryKey | DokployKeys;

/** Keeps the secrets of a job until the worker has used them. Never in the database, because backups are copies of it. */
export function queueLogin(settings: SecretSettings, run: JobRun, login: QueuedSecret) {
  if (!settings.FLEET_SECRET_KEY) throw new Error('FLEET_SECRET_KEY is not set');
  writeSealedFile(fileOf(settings, run), JSON.stringify(login), settings.FLEET_SECRET_KEY);
}

function readQueued<Schema extends z.ZodType>(
  settings: SecretSettings,
  run: JobRun,
  schema: Schema,
): z.infer<Schema> | null {
  const file = fileOf(settings, run);
  if (!settings.FLEET_SECRET_KEY || !existsSync(file)) return null;
  return schema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
}

export const readQueuedLogin = (settings: SecretSettings, run: JobRun): Login | null =>
  readQueued(settings, run, loginSchema);

export const readQueuedTemporaryKey = (settings: SecretSettings, run: JobRun): string | null =>
  readQueued(settings, run, temporaryKeySchema)?.temporaryKey ?? null;

export const readQueuedDokployKeys = (settings: SecretSettings, run: JobRun): DokployKeys | null =>
  readQueued(settings, run, dokployKeysSchema);

export const eraseQueuedLogin = (settings: SecretSettings, run: JobRun) =>
  rmSync(fileOf(settings, run), { force: true });

/** Whether the sealed file can still be there, such as when it could not be erased. */
export function isLoginLeft(settings: Pick<SecretSettings, 'FLEET_DATA_DIRECTORY'>, run: JobRun): boolean {
  try {
    // Undefined only when it is not there. Every other problem is thrown, and proves nothing.
    return statSync(fileOf(settings, run), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

/**
 * Erases every file but those of jobs in these states: what a worker or a server function that was cut off left behind,
 * and what could not be erased before.
 */
export function eraseForgottenLogins(
  database: Database,
  settings: Pick<SecretSettings, 'FLEET_DATA_DIRECTORY'>,
  keptStates: readonly JobStatus[],
) {
  const directory = queuedLoginsDirectoryIn(settings.FLEET_DATA_DIRECTORY);
  if (!existsSync(directory) || readdirSync(directory).length === 0) return;
  // As one step, because the web process saves a login just before the job that it belongs to.
  database.transaction(
    (transaction) => {
      const kept = transaction
        .select({ id: job.id, queuedAt: job.queuedAt })
        .from(job)
        .where(inArray(job.status, [...keptStates]))
        .all()
        .map(nameOf);
      const forgotten = readdirSync(directory).filter((name) => !kept.includes(name));
      const problems: unknown[] = [];
      for (const name of forgotten) {
        try {
          rmSync(join(directory, name), { force: true });
        } catch (error) {
          problems.push(error);
        }
      }
      // Only now, so that one that cannot be erased keeps no other.
      if (problems.length > 0) throw problems[0];
    },
    { behavior: 'immediate' },
  );
}
