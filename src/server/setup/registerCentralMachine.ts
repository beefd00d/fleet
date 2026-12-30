import { eq } from 'drizzle-orm';
import { centralRoleCode, splitIdentifier, type CentralMachine, type ChangeResult } from '../../shared';
import type { Database } from '../database/connection';
import { identifierHistory, location, machine, reservedLabel, role } from '../database/schema';
import { saveDetection } from '../detection/applyDetection';
import { recordEvent } from '../events/events';
import { findIdentifierProblem, findLocationProblem, findNameInUse } from '../machines/labelRules';
import type { WebSettings } from '../settings';
import { logProblems, readCentralDetection } from './centralFacts';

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
  const detected = readCentralDetection(settings.FLEET_AUDIT_DIRECTORY);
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
      const central = transaction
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
          // Until fleet-audit reports the full name.
          tailnetName: detected?.detection.addresses?.found.some(({ scope }) => scope === 'tailnet') ? name : null,
        })
        .returning()
        .get();
      const { id: machineId } = central;
      if (detected) logProblems(saveDetection(transaction, central, detected.detection, detected.seenAt));
      // It was on the list because this machine has it.
      const reservation = transaction.delete(reservedLabel).where(eq(reservedLabel.name, name)).returning().get();
      if (reservation?.identifier && reservation.identifier !== input.identifier) {
        // The machine had this identifier outside Fleet, so it must stay blocked.
        transaction
          .insert(identifierHistory)
          .values({ machineId, identifier: reservation.identifier, changedAt: new Date() })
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
