import { eq } from 'drizzle-orm';
import { centralRoleCode, splitIdentifier, type CentralMachine, type ChangeResult } from '../../shared';
import type { Database } from '../database/connection';
import { identifierHistory, location, machine, machineAddress, reservedLabel, role } from '../database/schema';
import { recordEvent } from '../events/events';
import { findAddressProblem } from '../machines/addresses';
import { findIdentifierProblem, findLocationProblem, findNameInUse } from '../machines/labelRules';
import type { WebSettings } from '../settings';
import { readCentralAddresses } from './centralFacts';

type InstallerSettings = Pick<WebSettings, 'FLEET_CENTRAL_NAME' | 'FLEET_AUDIT_DIRECTORY'>;

/** Makes the machine that Fleet runs on a machine in Fleet. The installer has already set it up, so it is active. */
export function registerCentralMachine(
  database: Database,
  input: CentralMachine,
  settings: InstallerSettings,
  actor: string,
): ChangeResult<{ machineId: string }> {
  // The name is the hostname, which only the installer can change.
  const name = settings.FLEET_CENTRAL_NAME ?? input.name;
  const addresses = readCentralAddresses(settings.FLEET_AUDIT_DIRECTORY);
  return database.transaction(
    (transaction) => {
      if (transaction.select({ id: machine.id }).from(machine).where(eq(machine.isCentral, true)).get()) {
        return { ok: false, problem: 'This machine is already registered' };
      }
      const management = transaction.select().from(role).where(eq(role.code, centralRoleCode)).get();
      const chosenLocation = transaction.select().from(location).where(eq(location.id, input.locationId)).get();
      if (!management || !chosenLocation) {
        return { ok: false, problem: 'This role or location no longer exists. Load the page again' };
      }
      const problem =
        findNameInUse(transaction, name) ??
        findLocationProblem(transaction, chosenLocation) ??
        findIdentifierProblem(transaction, {
          identifier: input.identifier,
          name,
          role: management,
          location: chosenLocation,
        });
      if (problem) return { ok: false, problem };

      transaction.update(location).set({ inUse: true }).where(eq(location.id, chosenLocation.id)).run();
      const { id: machineId } = transaction
        .insert(machine)
        .values({
          name,
          kind: input.kind,
          isCentral: true,
          lifecycle: 'active',
          primaryRoleId: management.id,
          locationId: chosenLocation.id,
          identifier: input.identifier,
          sequence: splitIdentifier(input.identifier).sequence,
          tailnetName: addresses.some(({ scope }) => scope === 'tailnet') ? name : null,
        })
        .returning({ id: machine.id })
        .get();
      const withPrimary = new Set<string>();
      const seenAt = new Date();
      for (const address of addresses) {
        // Another machine can have it only by a typing mistake, which must not stop the registration.
        if (findAddressProblem(transaction, address.address, { mustBePublic: false })) continue;
        const group = `${address.family} ${address.scope}`;
        transaction
          .insert(machineAddress)
          .values({
            ...address,
            machineId,
            isPrimary: !withPrimary.has(group),
            source: 'detected',
            firstSeenAt: seenAt,
            lastSeenAt: seenAt,
          })
          .onConflictDoNothing()
          .run();
        withPrimary.add(group);
      }
      // It was on the list because this machine has it.
      const reservation = transaction.delete(reservedLabel).where(eq(reservedLabel.name, name)).returning().get();
      if (reservation?.identifier && reservation.identifier !== input.identifier) {
        // The machine had this identifier outside Fleet, so it must stay blocked.
        transaction
          .insert(identifierHistory)
          .values({ machineId, identifier: reservation.identifier, changedAt: seenAt })
          .onConflictDoNothing()
          .run();
      }
      recordEvent(transaction, {
        machineId,
        type: 'machine_added',
        message: `Registered as ${name} (${input.identifier}), the machine that Fleet runs on`,
        actor,
      });
      return { ok: true, machineId };
    },
    { behavior: 'immediate' },
  );
}
