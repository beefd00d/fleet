import { and, eq, sql } from 'drizzle-orm';
import {
  centralRoleCode,
  isHostRole,
  isSameDetail,
  kindsWithParent,
  listChanges,
  machineDetailsSchema,
  splitIdentifier,
  type ChangeResult,
  type FieldChange,
  type MachineAssignment,
  type MachineUpdate,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { location, machine, machineRole, machineTag, provider, role, tag } from '../database/schema';
import { recordEvent } from '../events/events';
import { findIdentifierProblem, findLocationProblem, findNumberProblem, releaseUnusedLocations } from './labelRules';
import { readDetails } from './readMachine';

const longestValueInEvent = 120;

const shorten = (text: string) =>
  text.length > longestValueInEvent ? `${text.slice(0, longestValueInEvent)}...` : text;

const describeChanges = (changes: FieldChange[]) =>
  changes.map(({ label, before, after }) => `${label}: ${shorten(before)} → ${shorten(after)}`).join('\n');

/** Finds the machine, and refuses when it is not as the owner saw it. */
function findUnchanged(
  database: Reader,
  { machineId, seenUpdatedAt }: { machineId: string; seenUpdatedAt: number },
): { target: typeof machine.$inferSelect } | { problem: string } {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return { problem: 'This machine no longer exists' };
  if (target.updatedAt.getTime() !== seenUpdatedAt) {
    return { problem: 'This machine was changed after you opened the page' };
  }
  return { target };
}

export function updateMachine(database: Database, input: MachineUpdate, actor: string): ChangeResult {
  const { machineId } = input;
  return database.transaction(
    (transaction) => {
      const found = findUnchanged(transaction, input);
      const before = readDetails(transaction, machineId);
      if ('problem' in found) return { ok: false, problem: found.problem };
      const { target } = found;
      // Together with the other fields, because some only fit each other.
      const { data: details, error } = machineDetailsSchema.safeParse({ ...before, ...input.changes });
      if (error) return { ok: false, problem: error.issues[0]?.message ?? 'This value is not right' };
      const changes = before ? listChanges(before, details) : [];
      if (changes.length === 0) return { ok: true };

      if (details.kind !== target.kind && [details.kind, target.kind].some((kind) => kindsWithParent.includes(kind))) {
        return { ok: false, problem: 'A virtual machine or container cannot become something else, or the other way' };
      }
      // One that was saved before this rule does not keep the other fields from being changed.
      if (
        before &&
        !isSameDetail('additionalRoleCodes', before, details) &&
        details.additionalRoleCodes.some(isHostRole)
      ) {
        return {
          ok: false,
          problem: 'Proxmox and TrueNAS are the whole system of a machine, so they can only be its main role',
        };
      }
      const roles = findAdditionalRoles(transaction, target.primaryRoleId, details.additionalRoleCodes);
      if ('problem' in roles) return { ok: false, problem: roles.problem };

      const { providerName, additionalRoleCodes: _codes, tags, ...columns } = details;
      transaction
        .update(machine)
        .set({ ...columns, providerId: providerName && findOrAddProvider(transaction, providerName) })
        .where(eq(machine.id, machineId))
        .run();
      transaction.delete(machineRole).where(eq(machineRole.machineId, machineId)).run();
      roles.ids.forEach((roleId) => transaction.insert(machineRole).values({ machineId, roleId }).run());
      transaction.delete(machineTag).where(eq(machineTag.machineId, machineId)).run();
      for (const name of new Set(tags)) {
        transaction
          .insert(machineTag)
          .values({ machineId, tagId: findOrAddTag(transaction, name) })
          .run();
      }
      recordEvent(transaction, { machineId, type: 'machine_changed', message: describeChanges(changes), actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

const readRole = (database: Reader, id: string | null) =>
  id === null ? undefined : database.select().from(role).where(eq(role.id, id)).get();

const hasChildren = (database: Reader, machineId: string) =>
  Boolean(database.select({ id: machine.id }).from(machine).where(eq(machine.parentId, machineId)).get());

function findAdditionalRoles(
  database: Reader,
  primaryRoleId: string | null,
  codes: string[],
): { ids: string[] } | { problem: string } {
  const ids: string[] = [];
  for (const code of new Set(codes)) {
    const found = database.select().from(role).where(eq(role.code, code)).get();
    if (!found) return { problem: `There is no role with the code ${code}` };
    if (found.id === primaryRoleId) return { problem: `${found.name} is already the main role` };
    if (code === centralRoleCode) return { problem: `${found.name} is only for the machine that Fleet runs on` };
    ids.push(found.id);
  }
  return { ids };
}

function findOrAddProvider(transaction: Transaction, name: string): string {
  const known = transaction
    .select({ id: provider.id })
    .from(provider)
    .where(sql`${provider.name} = ${name} collate nocase`)
    .get();
  return (known ?? transaction.insert(provider).values({ name }).returning({ id: provider.id }).get()).id;
}

function findOrAddTag(transaction: Transaction, name: string): string {
  const known = transaction.select({ id: tag.id }).from(tag).where(eq(tag.name, name)).get();
  return (known ?? transaction.insert(tag).values({ name }).returning({ id: tag.id }).get()).id;
}

/** Changes the main role or the location, and the identifier only when the owner took the new one. */
export function assignMachine(database: Database, input: MachineAssignment, actor: string): ChangeResult {
  const { machineId, primaryRoleId, locationId } = input;
  return database.transaction(
    (transaction) => {
      const found = findUnchanged(transaction, input);
      if ('problem' in found) return { ok: false, problem: `${found.problem}. Load the page again` };
      const { target } = found;
      // Back to the role and location that a kept identifier was made for, the suggested one is the machine's own.
      const newIdentifier = input.newIdentifier === target.identifier ? null : input.newIdentifier;
      const findLocation = (id: string | null) =>
        id === null ? undefined : transaction.select().from(location).where(eq(location.id, id)).get();
      const [oldRole, newRole] = [readRole(transaction, target.primaryRoleId), readRole(transaction, primaryRoleId)];
      const [oldLocation, newLocation] = [findLocation(target.locationId), findLocation(locationId)];
      if (!newRole || !newLocation) {
        return { ok: false, problem: 'This role or location no longer exists. Load the page again' };
      }
      if (!oldRole || !oldLocation) {
        return { ok: false, problem: 'This machine has no role and location yet' };
      }
      if ((newRole.code === centralRoleCode) !== target.isCentral) {
        return { ok: false, problem: 'The management role belongs to the machine that Fleet runs on, and only to it' };
      }
      if (newRole.id === oldRole.id && newLocation.id === oldLocation.id) {
        return { ok: false, problem: 'Neither the role nor the location is different' };
      }
      if (newRole.id !== oldRole.id && !isHostRole(newRole.code) && hasChildren(transaction, machineId)) {
        return {
          ok: false,
          problem: 'There are machines inside this one, so its main role can only be Proxmox node or TrueNAS',
        };
      }
      const problem =
        findLocationProblem(transaction, newLocation) ??
        (newIdentifier === null
          ? findNumberProblem(transaction, { role: newRole, location: newLocation, sequence: target.sequence })
          : findIdentifierProblem(transaction, {
              identifier: newIdentifier,
              name: target.name,
              role: newRole,
              location: newLocation,
            }));
      if (problem) return { ok: false, problem };

      transaction.update(location).set({ inUse: true }).where(eq(location.id, newLocation.id)).run();
      transaction
        .delete(machineRole)
        .where(and(eq(machineRole.machineId, machineId), eq(machineRole.roleId, newRole.id)))
        .run();
      transaction
        .update(machine)
        .set({
          primaryRoleId,
          locationId,
          ...(newIdentifier && { identifier: newIdentifier, sequence: splitIdentifier(newIdentifier).sequence }),
        })
        .where(eq(machine.id, machineId))
        .run();
      releaseUnusedLocations(transaction, target);
      const oldIdentifier = target.identifier ?? 'none';
      const changes = [
        { label: 'Role', before: oldRole.name, after: newRole.name },
        { label: 'Location', before: oldLocation.city, after: newLocation.city },
        { label: 'Identifier', before: oldIdentifier, after: newIdentifier ?? oldIdentifier },
      ].filter(({ before, after }) => before !== after);
      recordEvent(transaction, { machineId, type: 'machine_changed', message: describeChanges(changes), actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}
