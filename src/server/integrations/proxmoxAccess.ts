import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { writeLog } from '../log';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';

type KeySettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'>;

/** `tokenId` is as Proxmox writes it, such as `fleet@pve!fleet`. */
const tokenSchema = z.strictObject({ tokenId: z.string(), secret: z.uuid() });
type ProxmoxToken = z.infer<typeof tokenSchema>;

const tokenFileOf = (settings: KeySettings, machineId: string) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), `proxmox-${machineId}`);

/** Null when there is none, or none that can be opened. The setup of the node then makes a new one. */
export function readProxmoxToken(settings: KeySettings, machineId: string): ProxmoxToken | null {
  const file = tokenFileOf(settings, machineId);
  if (!existsSync(file) || !settings.FLEET_SECRET_KEY) return null;
  try {
    return tokenSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The API token of a Proxmox node cannot be decrypted', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return null;
  }
}

export function saveProxmoxToken(settings: KeySettings, machineId: string, token: ProxmoxToken) {
  if (!settings.FLEET_SECRET_KEY) throw new Error('FLEET_SECRET_KEY is not set');
  writeSealedFile(tokenFileOf(settings, machineId), JSON.stringify(token), settings.FLEET_SECRET_KEY);
}
