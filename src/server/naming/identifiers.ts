import { and, eq, ne } from 'drizzle-orm';
import { largestSequence, smallestSequence, type IdentifierPreview, type IdentifierRequest } from '../../shared';
import type { Database } from '../database/connection';
import { identifierHistory, location, machine, reservedLabel, role } from '../database/schema';
import { findCodeUser } from '../locations/locations';
import { checkName } from './names';

const digitsInSequence = 2;
/** The role of the one machine that Fleet runs on. */
const centralRoleCode = 'mgt';

interface IdentifierParts {
  roleCode: string;
  sequence: number;
  locationCode: string;
}

export const buildIdentifier = ({ roleCode, sequence, locationCode }: IdentifierParts) =>
  `${roleCode}${String(sequence).padStart(digitsInSequence, '0')}.${locationCode}`;

const refuse = (problem: string): IdentifierPreview => ({ identifier: null, problem });

/**
 * The identifier for a new machine, or for the machine that already has this name after a change of role or location.
 * It is not kept free: only saving the machine takes it, and the database then refuses one that is no longer free.
 */
export function previewIdentifier(
  database: Database,
  { roles: [mainRoleId = ''], locationId, name }: IdentifierRequest,
): IdentifierPreview {
  const mainRole = database.select().from(role).where(eq(role.id, mainRoleId)).get();
  const place = database.select().from(location).where(eq(location.id, locationId)).get();
  if (!mainRole || !place) {
    return refuse('This role or location no longer exists. Load the page again');
  }

  const existing = database.select().from(machine).where(eq(machine.name, name)).get();
  const central = database
    .select({ id: machine.id, name: machine.name })
    .from(machine)
    .where(eq(machine.isCentral, true))
    .get();
  // The central machine is the one that can be on the owner's list already. Registering it releases its reservation.
  const isRegisteringCentral = mainRole.code === centralRoleCode && !central;
  const { status, problem } = checkName(database, name);
  const isOwnName = existing ? existing.lifecycle !== 'retired' : status === 'reserved' && isRegisteringCentral;
  if (problem !== null && !isOwnName) {
    return refuse(problem);
  }
  if (mainRole.code === centralRoleCode && central && central.id !== existing?.id) {
    return refuse(`${mainRole.name} is only for ${central.name ?? 'the machine'}, which Fleet runs on`);
  }
  const codeUser = findCodeUser(database, place);
  if (codeUser) {
    return refuse(
      `${codeUser.city} (${codeUser.country}) already uses the code ${place.code}. ` +
        `Give ${place.city} another code, or choose another place`,
    );
  }

  const withSequence = (sequence: number) =>
    buildIdentifier({ roleCode: mainRole.code, sequence, locationCode: place.code });
  if (existing?.identifier && existing.sequence && existing.identifier === withSequence(existing.sequence)) {
    return { identifier: existing.identifier, problem: null };
  }

  const used = listUsedIdentifiers(database, name);
  // A machine that kept its identifier after a change still holds its number for the new role and location.
  const heldSequences = new Set(
    database
      .select({ sequence: machine.sequence })
      .from(machine)
      .where(
        and(
          eq(machine.primaryRoleId, mainRole.id),
          eq(machine.locationId, place.id),
          existing && ne(machine.id, existing.id),
        ),
      )
      .all()
      .map(({ sequence }) => sequence),
  );
  const reservation = database.select().from(reservedLabel).where(eq(reservedLabel.name, name)).get();
  const numbers = Array.from({ length: largestSequence }, (_, index) => index + smallestSequence);
  const free = numbers
    .map((sequence) => ({ sequence, identifier: withSequence(sequence) }))
    .filter(({ sequence, identifier }) => !used.has(identifier) && !heldSequences.has(sequence));
  const [next] = free;
  const own = free.find(({ identifier }) => identifier === reservation?.identifier);
  const chosen = own ?? next;
  return chosen
    ? { identifier: chosen.identifier, problem: null }
    : refuse(`All ${largestSequence} numbers for ${mainRole.name} in ${place.city} are used`);
}

/**
 * Every identifier that a machine has, had, or has outside Fleet. None of them may be given out. The one that is
 * reserved together with this name is left out, because it belongs to the machine that is being added.
 */
function listUsedIdentifiers(database: Database, name: string): Set<string> {
  return new Set(
    [
      database.select({ identifier: machine.identifier }).from(machine).all(),
      database.select({ identifier: identifierHistory.identifier }).from(identifierHistory).all(),
      database
        .select({ identifier: reservedLabel.identifier })
        .from(reservedLabel)
        .where(ne(reservedLabel.name, name))
        .all(),
    ].flatMap((rows) => rows.flatMap(({ identifier }) => identifier ?? [])),
  );
}
