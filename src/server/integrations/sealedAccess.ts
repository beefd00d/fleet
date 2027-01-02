import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import type { ChangeResult } from '../../shared';
import { writeLog } from '../log';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';

export type AccessSettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'>;

export type SavedAccess<Access> = { state: 'missing' } | { state: 'unreadable' } | { state: 'set'; access: Access };

export interface SealedAccess<Access> {
  /** From the file each time, so that a change works in the worker at once. */
  read: (settings: AccessSettings) => SavedAccess<Access>;
  /** `saveRest` is for what belongs to it in the database. The old access stays when that fails. */
  save: (settings: AccessSettings, access: Access, saveRest?: () => void) => ChangeResult;
  remove: (settings: AccessSettings) => void;
}

/** Secrets in a file that only Fleet's key opens, such as the access to a service. `fileName` is locked in, so it can never change. */
export function defineSealedAccess<Schema extends z.ZodType>({
  directoryIn = integrationKeysDirectoryIn,
  fileName,
  label,
  schema,
}: {
  directoryIn?: (dataDirectory: string) => string;
  fileName: string;
  /** For the log, such as `The key of Dokploy`. */
  label: string;
  schema: Schema;
}): SealedAccess<z.infer<Schema>> {
  const fileIn = (settings: AccessSettings) => join(directoryIn(settings.FLEET_DATA_DIRECTORY), fileName);
  return {
    read: (settings) => {
      const file = fileIn(settings);
      if (!existsSync(file)) return { state: 'missing' };
      if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
      try {
        const access = schema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
        return { state: 'set', access };
      } catch (error) {
        // Only the type, because the message of a failed parse can repeat what it read.
        writeLog('error', `${label} cannot be decrypted`, { error: error instanceof Error ? error.name : 'unknown' });
        return { state: 'unreadable' };
      }
    },
    save: (settings, access, saveRest) => {
      if (!settings.FLEET_SECRET_KEY) {
        return {
          ok: false,
          problem: 'Fleet has no key to encrypt secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
        };
      }
      const text = JSON.stringify(schema.parse(access));
      writeSealedFile(fileIn(settings), text, settings.FLEET_SECRET_KEY, saveRest);
      return { ok: true };
    },
    remove: (settings) => rmSync(fileIn(settings), { force: true }),
  };
}
