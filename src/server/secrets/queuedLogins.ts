import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loginSchema, type Login } from '../../shared';
import { queuedLoginsDirectoryIn } from '../settings';
import { readSealedFile, writeSealedFile } from './sealedFile';

/** The settings that say where secrets are and what opens them. */
export interface SecretSettings {
  FLEET_DATA_DIRECTORY: string;
  FLEET_SECRET_KEY?: string | undefined;
}

const fileOf = ({ FLEET_DATA_DIRECTORY }: SecretSettings, jobId: string) =>
  join(queuedLoginsDirectoryIn(FLEET_DATA_DIRECTORY), jobId);

/** Keeps the passwords of a job until the worker has used them. Never in the database, because backups are copies of it. */
export function queueLogin(settings: SecretSettings, jobId: string, login: Login) {
  if (!settings.FLEET_SECRET_KEY) throw new Error('FLEET_SECRET_KEY is not set');
  writeSealedFile(fileOf(settings, jobId), JSON.stringify(login), settings.FLEET_SECRET_KEY);
}

export function readQueuedLogin(settings: SecretSettings, jobId: string): Login | null {
  const file = fileOf(settings, jobId);
  if (!settings.FLEET_SECRET_KEY || !existsSync(file)) return null;
  return loginSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
}

export const eraseQueuedLogin = (settings: SecretSettings, jobId: string) =>
  rmSync(fileOf(settings, jobId), { force: true });

/** Removes what a worker or a server function that was cut off left behind. */
export function eraseForgottenLogins(settings: SecretSettings, waitingJobIds: readonly string[]) {
  const directory = queuedLoginsDirectoryIn(settings.FLEET_DATA_DIRECTORY);
  if (!existsSync(directory)) return;
  readdirSync(directory)
    .filter((name) => !waitingJobIds.includes(name))
    .forEach((name) => rmSync(join(directory, name), { force: true }));
}
