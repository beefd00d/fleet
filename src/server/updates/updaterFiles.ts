import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { installedVersionSchema, updateReportSchema } from '../../shared';
import { describeError, writeLog } from '../log';

// The folders that Fleet shares with the updater on the machine. See "The update button" in docs/security.md.
const requestFileIn = (hostDirectory: string) => join(hostDirectory, 'request', 'version');

/** The updater watches this file. It is renamed into place, so that it never sees half a version number. */
export function writeUpdateRequest(hostDirectory: string, version: string) {
  const requestFile = requestFileIn(hostDirectory);
  writeFileSync(`${requestFile}.new`, version);
  renameSync(`${requestFile}.new`, requestFile);
}

export const removeUpdateRequest = (hostDirectory: string) => rmSync(requestFileIn(hostDirectory), { force: true });

export const readUpdateReport = (hostDirectory: string | undefined) =>
  readStatusFile(hostDirectory, 'update.json', updateReportSchema);

export const readInstalledVersion = (hostDirectory: string | undefined) =>
  readStatusFile(hostDirectory, 'installed.json', installedVersionSchema);

function readStatusFile<Schema extends z.ZodType>(
  hostDirectory: string | undefined,
  name: string,
  schema: Schema,
): z.infer<Schema> | null {
  if (!hostDirectory) {
    return null;
  }
  try {
    return schema.parse(JSON.parse(readFileSync(join(hostDirectory, 'status', name), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeLog('warning', 'A file from the updater cannot be read', { name, error: describeError(error) });
    }
    return null;
  }
}
