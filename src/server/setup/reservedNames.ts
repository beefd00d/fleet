import { asc, eq } from 'drizzle-orm';
import {
  formatReservedNames,
  parseReservedNames,
  type ChangeResult,
  type ReservedName,
  type ReservedNamesChange,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, reservedLabel } from '../database/schema';
import { recordEvent } from '../events/events';
import { markItemSkipped, reservedNamesItem } from './skippedItems';

export const listReservedNames = (database: Reader): ReservedName[] =>
  database
    .select({ name: reservedLabel.name, identifier: reservedLabel.identifier })
    .from(reservedLabel)
    .orderBy(asc(reservedLabel.name))
    .all();

/** Replaces the whole list with what the owner typed. */
export function saveReservedNames(
  database: Database,
  { text, seen }: ReservedNamesChange,
  actor: string,
): ChangeResult<{ count: number }> {
  const { names, problems } = parseReservedNames(text);
  if (problems.length > 0) return { ok: false, problem: problems.join('. ') };
  return database.transaction(
    (transaction) => {
      const inFleet = names.find(({ name }) =>
        transaction.select({ id: machine.id }).from(machine).where(eq(machine.name, name)).get(),
      );
      if (inFleet)
        return { ok: false, problem: `${inFleet.name} is a machine in Fleet, so it does not need to be reserved` };

      const current = listReservedNames(transaction);
      const known = `${seen}\n${formatReservedNames(names)}`.split('\n');
      const unseen = current.find((entry) => !known.includes(formatReservedNames([entry])));
      if (unseen) {
        return {
          ok: false,
          problem: `${unseen.name} was added to the list after you opened it. Add it here too, or reload the page`,
        };
      }
      const before = current.map(({ name }) => name);
      const after = names.map(({ name }) => name);
      transaction.delete(reservedLabel).run();
      names.forEach((values) => transaction.insert(reservedLabel).values(values).run());
      // An empty list says that there are none, so "Getting started" does not ask again.
      if (names.length === 0) markItemSkipped(transaction, reservedNamesItem);
      const added = after.filter((name) => !before.includes(name));
      const removed = before.filter((name) => !after.includes(name));
      recordEvent(transaction, {
        machineId: null,
        type: 'reserved_names_changed',
        message: `Reserved names: ${added.length} added, ${removed.length} removed, ${after.length} in all`,
        actor,
      });
      return { ok: true, count: after.length };
    },
    { behavior: 'immediate' },
  );
}
