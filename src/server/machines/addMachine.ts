import { eq } from 'drizzle-orm';
import {
  centralRoleCode,
  describeReservedOrder,
  findSetupExclusion,
  isOrder,
  needsPublicAddress,
  splitIdentifier,
  storageRoleCode,
  type ChangeResult,
  type NewMachine,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { location, machine, machineAddress, role } from '../database/schema';
import { recordEvent } from '../events/events';
import { addAddressTo, findAddressProblem, type DetectedLocation } from './addresses';
import { findOrAddProvider } from './changeMachine';
import {
  findIdentifierProblem,
  findLocationProblem,
  findNameInUse,
  findNameProblem,
  findReservation,
  releaseReservation,
  releaseUnusedLocations,
} from './labelRules';

/** Nothing is detected at home, where nothing is looked up. */
type Origin = { actor: string } & DetectedLocation;

const applicationRoleCode = 'app';

/** A name on the list belongs to a machine that exists. So it is refused for an order, and otherwise until the owner confirms it. */
function findNewNameProblem(database: Reader, input: NewMachine): string | null {
  const { name, usesReservedName } = input;
  if (isOrder(input) && findReservation(database, name)) return describeReservedOrder(name);
  return usesReservedName ? findNameInUse(database, name) : findNameProblem(database, name);
}

/** Undefined when there is no such role any more, and null for a network device, which has none. */
function findMainRole(database: Reader, input: NewMachine) {
  if (input.kind === 'network_device') return null;
  const condition = input.kind === 'sftp' ? eq(role.code, storageRoleCode) : eq(role.id, input.primaryRoleId);
  return database.select().from(role).where(condition).get();
}

function describeAdded(input: NewMachine, address: string | null) {
  const label = 'identifier' in input ? `${input.name} (${input.identifier})` : input.name;
  if (isOrder(input)) return `Reserved ${label} for a machine that has not been ordered yet`;
  return `Added as ${label}${address === null ? '' : ` with the address ${address}`}`;
}

/** Adds a machine, or an order that waits for its address. The owner has seen the identifier it gets. */
export function addMachine(
  database: Database,
  input: NewMachine,
  { actor, detectedLocation, detectedLocationSource }: Origin,
): ChangeResult<{ machineId: string }> {
  return database.transaction(
    (transaction) => {
      const mainRole = findMainRole(transaction, input);
      const chosenLocation = transaction.select().from(location).where(eq(location.id, input.locationId)).get();
      if (mainRole === undefined || !chosenLocation) {
        return { ok: false, problem: 'This role or location no longer exists. Reload the page' };
      }
      if (mainRole?.code === centralRoleCode) {
        return { ok: false, problem: `${mainRole.name} is only for the Fleet host` };
      }
      const address = 'address' in input ? input.address : null;
      const identifier = 'identifier' in input ? input.identifier : null;
      const problem =
        findNewNameProblem(transaction, input) ??
        findLocationProblem(transaction, chosenLocation) ??
        (mainRole && identifier
          ? findIdentifierProblem(transaction, {
              identifier,
              name: input.name,
              role: mainRole,
              location: chosenLocation,
            })
          : null) ??
        (address === null
          ? null
          : findAddressProblem(transaction, address, { mustBePublic: needsPublicAddress(input) }));
      if (problem) return { ok: false, problem };

      transaction.update(location).set({ inUse: true }).where(eq(location.id, chosenLocation.id)).run();
      const hasNothingToSetUp = findSetupExclusion(input.kind, mainRole?.code ?? null) !== null;
      const { id: machineId } = transaction
        .insert(machine)
        .values({
          name: input.name,
          kind: input.kind,
          hosting: input.hosting,
          primaryRoleId: mainRole?.id ?? null,
          locationId: chosenLocation.id,
          identifier,
          sequence: identifier === null ? null : splitIdentifier(identifier).sequence,
          lifecycle: isOrder(input) ? 'awaiting_ip' : hasNothingToSetUp ? 'active' : 'draft',
          acceptsNewServices: mainRole?.code === applicationRoleCode,
          // The order card tells the owner to use the name there.
          providerLabel: isOrder(input) ? input.name : null,
          detectedLocation,
          detectedLocationSource,
          ...('providerName' in input &&
            input.providerName && { providerId: findOrAddProvider(transaction, input.providerName) }),
          ...('alwaysOn' in input && { alwaysOn: input.alwaysOn }),
          ...('notes' in input && { notes: input.notes }),
          ...('productName' in input && { productName: input.productName }),
          ...(input.kind === 'sftp' && {
            priceCents: input.priceCents,
            termMonths: input.termMonths,
            renewalDate: input.renewalDate,
          }),
        })
        .returning({ id: machine.id })
        .get();
      if (input.usesReservedName) releaseReservation(transaction, { machineId, name: input.name, identifier });
      if (address !== null) addAddressTo(transaction, { machineId, address, label: null, hosting: input.hosting });
      recordEvent(transaction, { machineId, type: 'machine_added', message: describeAdded(input, address), actor });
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
      releaseUnusedLocations(transaction, order);
      recordEvent(transaction, {
        machineId: null,
        type: 'order_cancelled',
        message: `Cancelled the order of ${order.name ?? ''} (${order.identifier ?? ''}). The name and identifier are available again`,
        actor,
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}
