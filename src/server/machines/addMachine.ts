import { eq } from 'drizzle-orm';
import { centralRoleCode, splitIdentifier, type ChangeResult, type NewMachine } from '../../shared';
import type { Database } from '../database/connection';
import { location, machine, machineAddress, role } from '../database/schema';
import { recordEvent } from '../events/events';
import { addAddressTo, findAddressProblem } from './addresses';
import { findIdentifierProblem, findLocationProblem, findNameProblem, releaseUnusedLocation } from './labelRules';

interface Origin {
  actor: string;
  /** What the lookup said about the address, kept for reference only. */
  detectedLocation: string | null;
}

const applicationRoleCode = 'app';

/** Adds a machine by its address, or an order that waits for one. The owner has seen the identifier it gets. */
export function addMachine(
  database: Database,
  input: NewMachine,
  { actor, detectedLocation }: Origin,
): ChangeResult<{ machineId: string }> {
  return database.transaction(
    (transaction) => {
      const chosenRole = transaction.select().from(role).where(eq(role.id, input.primaryRoleId)).get();
      const chosenLocation = transaction.select().from(location).where(eq(location.id, input.locationId)).get();
      if (!chosenRole || !chosenLocation) {
        return { ok: false, problem: 'This role or location no longer exists. Load the page again' };
      }
      if (chosenRole.code === centralRoleCode) {
        return { ok: false, problem: `${chosenRole.name} is only for the machine that Fleet runs on` };
      }
      const problem =
        findNameProblem(transaction, input.name) ??
        findLocationProblem(transaction, chosenLocation) ??
        findIdentifierProblem(transaction, { ...input, role: chosenRole, location: chosenLocation }) ??
        (input.address === null ? null : findAddressProblem(transaction, input.address, { mustBePublic: true }));
      if (problem) return { ok: false, problem };

      transaction.update(location).set({ inUse: true }).where(eq(location.id, chosenLocation.id)).run();
      const { id: machineId } = transaction
        .insert(machine)
        .values({
          name: input.name,
          kind: input.kind,
          primaryRoleId: chosenRole.id,
          locationId: chosenLocation.id,
          identifier: input.identifier,
          sequence: splitIdentifier(input.identifier).sequence,
          lifecycle: input.address === null ? 'awaiting_ip' : 'draft',
          acceptsNewServices: chosenRole.code === applicationRoleCode,
          // The order card tells the owner to use the name there.
          providerLabel: input.address === null ? input.name : null,
          detectedLocation,
        })
        .returning({ id: machine.id })
        .get();
      if (input.address !== null) {
        addAddressTo(transaction, { machineId, address: input.address, label: null });
      }
      recordEvent(transaction, {
        machineId,
        type: 'machine_added',
        message:
          input.address === null
            ? `Reserved ${input.name} (${input.identifier}) for a machine that is not ordered yet`
            : `Added as ${input.name} (${input.identifier}) with the address ${input.address}`,
        actor,
      });
      return { ok: true, machineId };
    },
    { behavior: 'immediate' },
  );
}

/** Forgets an order whose machine never existed. Its name and identifier become free again. */
export function cancelOrder(database: Database, machineId: string, actor: string): ChangeResult {
  return database.transaction(
    (transaction) => {
      const order = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      const address = transaction
        .select({ id: machineAddress.id })
        .from(machineAddress)
        .where(eq(machineAddress.machineId, machineId))
        .get();
      if (order?.lifecycle !== 'awaiting_ip' || address) {
        return { ok: false, problem: 'Only an order that still waits for its address can be cancelled' };
      }
      transaction.delete(machine).where(eq(machine.id, machineId)).run();
      const place = order.locationId
        ? transaction.select().from(location).where(eq(location.id, order.locationId)).get()
        : undefined;
      if (place) releaseUnusedLocation(transaction, place);
      recordEvent(transaction, {
        machineId: null,
        type: 'order_cancelled',
        message: `Cancelled the order of ${order.name ?? ''} (${order.identifier ?? ''}). Both are free again`,
        actor,
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}
