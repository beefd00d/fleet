import type { Reader } from '../database/connection';
import type { AccessSettings } from '../integrations/sealedAccess';
import { describeKeys } from './dokployKeys';

export const notConnectedNote = 'Dokploy is not connected to Fleet yet. See Settings > Integrations';

/** Why a setup does not prepare the machine for Dokploy, or null. Whether it is on the tailnet is known only when the step runs. */
export const findDokploySkip = (_database: Reader, settings: AccessSettings): string | null =>
  describeKeys(settings) === 'missing' ? notConnectedNote : null;
