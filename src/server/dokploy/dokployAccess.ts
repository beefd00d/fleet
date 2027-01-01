import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dokployAccessSchema, dokployPlaceSchema, type DokployPlace } from '../../shared';
import { defineSealedAccess } from '../integrations/sealedAccess';
import type { WorkerSettings } from '../settings';

/** Cannot change anything in Dokploy, and gets every secret as "[redacted]". For everything that Fleet asks on a schedule. */
export const dokployReadAccess = defineSealedAccess({
  fileName: 'dokploy-read',
  label: 'The read-only key of Dokploy',
  schema: dokployAccessSchema,
});

/** Can change everything in Dokploy. Only for a job that the owner started. */
export const dokploySetupAccess = defineSealedAccess({
  fileName: 'dokploy-setup',
  label: 'The key of Dokploy for setups',
  schema: dokployAccessSchema,
});

/** What the installer left, or null on a machine where its role has not run since Fleet can read Dokploy. */
export function readDokployPlace({
  FLEET_HOST_DIRECTORY: directory,
}: Pick<WorkerSettings, 'FLEET_HOST_DIRECTORY'>): DokployPlace | null {
  if (!directory) return null;
  try {
    return dokployPlaceSchema.parse(JSON.parse(readFileSync(join(directory, 'status', 'dokploy.json'), 'utf8')));
  } catch {
    return null;
  }
}
