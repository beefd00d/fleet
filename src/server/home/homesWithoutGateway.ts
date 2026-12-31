import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  checkDifferenceSchema,
  checkSeveritySchema,
  checkStatusSchema,
  expectationAuthorSchema,
  homePortsCheckKey,
  homePortsSnapshotSchema,
} from '../../shared';
import type { Transaction } from '../database/connection';
import { checkResult, expectedState, snapshot, type machine } from '../database/schema';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { requestTask } from '../schedules/schedules';
import { homePortsKey, readHomePorts, saveHomeSnapshot } from './homeSnapshots';

const settingKey = 'homes_without_gateway';
const longestWithoutGatewayMilliseconds = 24 * 60 * 60 * 1000;

const moment = z.coerce.date();
/** What is known about the open ports of a home. The dates are text in the setting. */
const homeStateSchema = z.object({
  leftAt: moment,
  ports: homePortsSnapshotSchema,
  fetchedAt: moment,
  result: z
    .object({
      status: checkStatusSchema,
      severity: checkSeveritySchema,
      actual: z.json(),
      firstSeenAt: moment,
      checkedAt: moment,
      differences: z.array(checkDifferenceSchema).nullable(),
      unknownSince: moment.nullable(),
      lastKnownStatus: checkStatusSchema.nullable(),
      lastKnownSeverity: checkSeveritySchema.nullable(),
    })
    .nullable(),
  accepted: z
    .object({ expected: z.json(), setBy: expectationAuthorSchema, reason: z.string().nullable(), updatedAt: moment })
    .nullable(),
});
const homesSchema = z.record(z.string(), homeStateSchema);
type Homes = z.infer<typeof homesSchema>;

/** Without those that had no gateway for too long. */
function readHomes(transaction: Transaction, now: Date): Homes {
  const homes = readSavedSetting(transaction, settingKey, homesSchema) ?? {};
  return Object.fromEntries(
    Object.entries(homes).filter(
      ([, { leftAt }]) => now.getTime() - leftAt.getTime() <= longestWithoutGatewayMilliseconds,
    ),
  );
}

export const forgetOldHomes = (transaction: Transaction, now = new Date()) =>
  writeSavedSetting(transaction, settingKey, readHomes(transaction, now));

const resultOf = (machineId: string) =>
  and(eq(checkResult.machineId, machineId), eq(checkResult.checkKey, homePortsCheckKey));
const acceptedOf = (machineId: string) =>
  and(eq(expectedState.machineId, machineId), eq(expectedState.checkKey, homePortsCheckKey));

/**
 * When a machine is no gateway of a home any more. What was found and accepted there belongs to the home, so it waits for the next gateway.
 * Takes the machine as it was before.
 */
export function leaveHome(
  transaction: Transaction,
  { id, locationId }: Pick<typeof machine.$inferSelect, 'id' | 'locationId'>,
  now = new Date(),
) {
  const seen = readHomePorts(transaction, id);
  // A gateway that never got to look knows nothing, and must not replace what waits already.
  if (seen?.data.checkedAt && locationId !== null) {
    const state = {
      leftAt: now,
      ports: seen.data,
      fetchedAt: seen.fetchedAt,
      result: transaction.select().from(checkResult).where(resultOf(id)).get() ?? null,
      accepted: transaction.select().from(expectedState).where(acceptedOf(id)).get() ?? null,
    };
    writeSavedSetting(transaction, settingKey, { ...readHomes(transaction, now), [locationId]: state });
  }
  transaction
    .delete(snapshot)
    .where(and(eq(snapshot.machineId, id), eq(snapshot.integration, homePortsKey)))
    .run();
  transaction.delete(checkResult).where(resultOf(id)).run();
  transaction.delete(expectedState).where(acceptedOf(id)).run();
}

type NewGateway = Pick<typeof machine.$inferSelect, 'id' | 'locationId' | 'isCentral'>;

/** Gives a new gateway what is known about its home. Without that the next look is the first one there. */
function takeOverHome(
  transaction: Transaction,
  { id: machineId, locationId, isCentral }: NewGateway,
  now = new Date(),
) {
  // Fleet cannot look at its own home from outside, so there a finding would never end.
  if (locationId === null || isCentral) return;
  const { [locationId]: state, ...others } = readHomes(transaction, now);
  if (!state) return;
  const { ports, fetchedAt, result, accepted } = state;
  saveHomeSnapshot(transaction, machineId, { integration: homePortsKey, payload: ports }, fetchedAt);
  const target = { machineId, checkKey: homePortsCheckKey };
  if (result)
    transaction
      .insert(checkResult)
      .values({ ...result, ...target })
      .run();
  if (accepted)
    transaction
      .insert(expectedState)
      .values({ ...accepted, ...target })
      .run();
  writeSavedSetting(transaction, settingKey, others);
}

/** When a machine becomes the gateway of a home. The home and its devices are asked soon. */
export function startWatchingHome(transaction: Transaction, gateway: NewGateway, actor: string) {
  takeOverHome(transaction, gateway);
  requestTask(transaction, { taskKey: 'home_ports_check', machineId: null, actor });
  requestTask(transaction, { taskKey: 'network_read', machineId: null, actor });
}
