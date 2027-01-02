import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeLog } from '../log';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';

export type SftpSettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'>;

/** The place and the user are locked in with it, so that the password never goes to another server than the one it was entered for. */
const secretSchema = z.object({ host: z.string(), port: z.number(), username: z.string(), password: z.string() });
type SftpSecret = z.infer<typeof secretSchema>;
type SftpPlace = Omit<SftpSecret, 'password'>;

export const secretFileOf = (settings: SftpSettings, machineId: string) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), `sftp-${machineId}`);

/** Null when there is none for this place and user, or when it cannot be opened. */
export function readSftpPassword(settings: SftpSettings, machineId: string, place: SftpPlace): string | null {
  const file = secretFileOf(settings, machineId);
  if (!settings.FLEET_SECRET_KEY || !existsSync(file)) return null;
  try {
    const secret = secretSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
    const isSame = secret.host === place.host && secret.port === place.port && secret.username === place.username;
    return isSame ? secret.password : null;
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The password of an SFTP storage cannot be decrypted', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

export const writeSftpPassword = (
  settings: SftpSettings & { FLEET_SECRET_KEY: string },
  machineId: string,
  { host, port, username, password }: SftpSecret,
  saveRest: () => void,
) =>
  writeSealedFile(
    secretFileOf(settings, machineId),
    JSON.stringify({ host, port, username, password }),
    settings.FLEET_SECRET_KEY,
    saveRest,
  );
