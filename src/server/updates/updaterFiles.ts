import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { installedVersionSchema, updateReportSchema } from '../../shared';
import { describeError, writeLog } from '../log';

// The folders that Fleet shares with the programs on the machine. See "The update button" in docs/security.md.
type RequestName = 'version' | 'pulse-backup';
export const requestFileIn = (hostDirectory: string, name: RequestName) => join(hostDirectory, 'request', name);

/** A program on the machine watches this file. It is renamed into place, so that it never sees half a request. */
export function writeRequest(hostDirectory: string, name: RequestName, content: string) {
  const requestFile = requestFileIn(hostDirectory, name);
  writeFileSync(`${requestFile}.new`, content);
  renameSync(`${requestFile}.new`, requestFile);
}

export const writeUpdateRequest = (hostDirectory: string, version: string) =>
  writeRequest(hostDirectory, 'version', version);

export const removeUpdateRequest = (hostDirectory: string) =>
  rmSync(requestFileIn(hostDirectory, 'version'), { force: true });

export const readUpdateReport = (hostDirectory: string | undefined) =>
  readStatusFile(hostDirectory, 'update.json', updateReportSchema);

export const readInstalledVersion = (hostDirectory: string | undefined) =>
  readStatusFile(hostDirectory, 'installed.json', installedVersionSchema);

export function readStatusFile<Schema extends z.ZodType>(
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
      writeLog('warning', 'A file from the machine cannot be read', { name, error: describeError(error) });
    }
    return null;
  }
}
