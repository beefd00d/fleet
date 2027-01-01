import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { logServersSchema, type LogServer } from '../../shared';
import type { Reader } from '../database/connection';
import { setting } from '../database/schema';
import { defineSealedAccess } from '../integrations/sealedAccess';
import { readSavedSetting } from '../savedSettings';

export const logServersKey = 'log_servers';

/** In the order in which they are asked. Null when this version cannot read the list, which is not the same as having none. */
export function readLogServers(database: Reader): LogServer[] | null {
  const isSaved = database.select({ key: setting.key }).from(setting).where(eq(setting.key, logServersKey)).get();
  return isSaved ? readSavedSetting(database, logServersKey, logServersSchema) : [];
}

const tokenSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The tokens of the gateway in front of both log servers. Every machine has `writeToken`, and only Fleet has `readToken`. */
export const logServerAccess = defineSealedAccess({
  fileName: 'log-servers',
  label: 'The access to the log servers',
  schema: z.strictObject({ readToken: tokenSchema, writeToken: tokenSchema }),
});
