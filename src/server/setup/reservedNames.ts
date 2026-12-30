import { asc, eq } from 'drizzle-orm';
import { parseReservedNames, type ChangeResult, type ReservedName } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, reservedLabel } from '../database/schema';
import { recordEvent } from '../events/events';

export const listReservedNames = (database: Reader): ReservedName[] =>
  database
    .select({ name: reservedLabel.name, identifier: reservedLabel.identifier })
    .from(reservedLabel)
    .orderBy(asc(reservedLabel.name))
    .all();

/** Replaces the whole list with what the owner typed. */
export function saveReservedNames(database: Database, text: string, actor: string): ChangeResult<{ count: number }> {
  const { names, problems } = parseReservedNames(text);
  if (problems.length > 0) return { ok: false, problem: problems.join('. ') };
  return database.transaction(
    (transaction) => {
      const inFleet = names.find(({ name }) =>
        transaction.select({ id: machine.id }).from(machine).where(eq(machine.name, name)).get(),
      );
      if (inFleet) return { ok: false, problem: `${inFleet.name} is a machine in Fleet, so it needs no reservation` };

      const before = listReservedNames(transaction).map(({ name }) => name);
      const after = names.map(({ name }) => name);
      transaction.delete(reservedLabel).run();
      names.forEach((values) => transaction.insert(reservedLabel).values(values).run());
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
