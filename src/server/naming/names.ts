import { eq, or } from 'drizzle-orm';
import { machineNameSchema, type NameCheck, type NameRequest } from '../../shared';
import type { Database } from '../database/connection';
import { location, machine, reservedLabel, role } from '../database/schema';
import { splitWords } from '../locations/placeNames';
import { findNameInUse, findNameProblem, findReservation } from '../machines/labelRules';
import type { NameWords } from './nameWords';

/** Whether a new machine can get this name. A word from the list of reserved words is allowed when the owner types it. */
export function checkName(database: Database, name: string): NameCheck {
  const { success, error } = machineNameSchema.safeParse(name);
  if (!success) {
    return { status: 'invalid', problem: error.issues[0]?.message ?? 'This is not a valid name' };
  }
  const takenProblem = findNameInUse(database, name);
  if (takenProblem !== null) return { status: 'taken', problem: takenProblem };
  const problem = findNameProblem(database, name);
  if (problem === null) return { status: 'available', problem };
  return { status: 'reserved', problem, identifier: findReservation(database, name)?.identifier ?? null };
}

/** Random words that no machine has or had, and that cannot be mistaken for a place, a role or a tool. */
export function suggestNames(
  database: Database,
  { words, reserved }: NameWords,
  { locationId, count }: Pick<NameRequest, 'locationId' | 'count'>,
): string[] {
  const excluded = new Set(reserved);
  database
    .select({ name: machine.name })
    .from(machine)
    .all()
    .forEach(({ name }) => name && excluded.add(name));
  database
    .select({ name: reservedLabel.name })
    .from(reservedLabel)
    .all()
    .forEach(({ name }) => excluded.add(name));
  database
    .select({ name: role.name })
    .from(role)
    .all()
    .forEach(({ name }) => splitWords(name).forEach((word) => excluded.add(word)));
  // The chosen place too: it is in use as soon as the machine is saved.
  database
    .select({ city: location.city })
    .from(location)
    .where(or(eq(location.common, true), eq(location.inUse, true), eq(location.id, locationId)))
    .all()
    .forEach(({ city }) => excluded.add(splitWords(city).join('-')));
  return pickRandom(
    words.filter((word) => !excluded.has(word)),
    count,
  );
}

function pickRandom(choices: string[], count: number): string[] {
  const remaining = [...choices];
  const picked: string[] = [];
  while (picked.length < count && remaining.length > 0) {
    picked.push(...remaining.splice(Math.floor(Math.random() * remaining.length), 1));
  }
  return picked;
}
