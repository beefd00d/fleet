import { eq } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { checkResult, expectedState } from '../database/schema';
import { readExpected } from './compare';

/** Of all open and accepted findings from outside, so that also the quick check and a machine that hides a port do not end them. */
export function listPortsThatAnswered(database: Reader, machineId: string): number[] {
  const open = database
    .select({ differences: checkResult.differences })
    .from(checkResult)
    .where(eq(checkResult.machineId, machineId))
    .all()
    .flatMap(({ differences }) => differences ?? []);
  const accepted = database
    .select({ expected: expectedState.expected })
    .from(expectedState)
    .where(eq(expectedState.machineId, machineId))
    .all()
    .flatMap((row) => readExpected(row) ?? []);
  const ports = [...open, ...accepted].flatMap(({ answeredAt = [] }) =>
    answeredAt.map((place) => Number(place.split(' ').at(-1))),
  );
  return [...new Set(ports)].filter((port) => Number.isInteger(port) && port > 0);
}
