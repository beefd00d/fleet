import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { logServersSchema, mostLogServers, type LogServer } from '../../shared';
import type { Reader, Transaction } from '../database/connection';
import { machineAddress, setting } from '../database/schema';
import { defineSealedAccess } from '../integrations/sealedAccess';
import { bringItemBack } from '../setup/skippedItems';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

export const logServersKey = 'log_servers';

export const noLogServers = 'There are no log servers yet';

/** In the order in which they are asked. Null when this version cannot read the list, which is not the same as having none. */
export function readLogServers(database: Reader): LogServer[] | null {
  const isSaved = database.select({ key: setting.key }).from(setting).where(eq(setting.key, logServersKey)).get();
  return isSaved ? readSavedSetting(database, logServersKey, logServersSchema) : [];
}

const tokenSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** The tokens of the gateway in front of both log servers. Every machine has `writeToken`, and only Fleet has `readToken`. */
export const logServerAccess = defineSealedAccess({
  fileName: 'log-servers',
  label: 'The log server access',
  schema: z.strictObject({ readToken: tokenSchema, writeToken: tokenSchema }),
});

/** The containers of Fleet reach only IPv4, and the other machines are told the same address. */
export const findTailnetIpv4 = (database: Reader, machineId: string): string | null =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get()?.address ?? null;

/** A new one goes to the end, and one that is there keeps its place. */
export function saveLogServer(transaction: Transaction, server: LogServer) {
  const servers = readLogServers(transaction);
  if (!servers) throw new Error('The list of log servers cannot be read');
  const isKnown = servers.some(({ machineId }) => machineId === server.machineId);
  const changed = isKnown
    ? servers.map((one) => (one.machineId === server.machineId ? server : one))
    : [...servers, server];
  writeSavedSetting(transaction, logServersKey, logServersSchema.parse(changed));
  if (changed.length === mostLogServers) bringItemBack(transaction, 'log_servers');
}
