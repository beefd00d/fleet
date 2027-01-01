import { and, eq, sql } from 'drizzle-orm';
import {
  centralRoleCode,
  detailLabel,
  findKindProblem,
  findSetupExclusion,
  isTrueNas,
  hasField,
  isHostRole,
  isSameDetail,
  isServer,
  kindsToAdd,
  listChanges,
  machineDetailsSchema,
  machineKindLabels,
  splitIdentifier,
  storageRoleCode,
  type ChangeResult,
  type DetailField,
  type FieldChange,
  type MachineAssignment,
  type MachineDetails,
  type MachineLifecycle,
  type MachineUpdate,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { location, machine, machineAddress, machineRole, machineTag, provider, role, tag } from '../database/schema';
import { recordEvent } from '../events/events';
import { findOtherGateway } from '../home/homeGateway';
import { leaveHome, startWatchingHome } from '../home/homesWithoutGateway';
import { hasJobAhead } from '../jobs/runningJobs';
import { isUsable, listAccess } from '../ssh/access';
import { findIdentifierProblem, findLocationProblem, findNumberProblem, releaseUnusedLocations } from './labelRules';
import { readDetails } from './readMachine';

const longestValueInEvent = 120;

const shorten = (text: string) =>
  text.length > longestValueInEvent ? `${text.slice(0, longestValueInEvent)}...` : text;

export const describeChanges = (changes: FieldChange[]) =>
  changes.map(({ label, before, after }) => `${label}: ${shorten(before)} → ${shorten(after)}`).join('\n');

/** Finds the machine, and refuses when it is not as the owner saw it. */
export function findUnchanged(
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
      const { data: wanted, error } = machineDetailsSchema.safeParse({ ...before, ...input.changes });
      if (error) return { ok: false, problem: error.issues[0]?.message ?? 'This value is not valid' };
      if (!before || listChanges(before, wanted).length === 0) return { ok: true };
      const details = resetHiddenFlags(target, wanted);

      const mainRole = readRole(transaction, target.primaryRoleId);
      const problem =
        (details.kind === target.kind
          ? null
          : findKindChangeProblem(transaction, target, mainRole?.code, details.kind)) ??
        findFieldProblem(target, before, wanted) ??
        (details.isHomeGateway && !target.isHomeGateway ? findGatewayProblem(transaction, target) : null);
      if (problem) return { ok: false, problem };
      // One that was saved before this rule does not keep the other fields from being changed.
      if (!isSameDetail('additionalRoleCodes', before, details) && details.additionalRoleCodes.some(isHostRole)) {
        return {
          ok: false,
          problem: "Proxmox and TrueNAS are a machine's whole operating system, so they can only be its main role",
        };
      }
      const roles = findAdditionalRoles(transaction, target.primaryRoleId, details.additionalRoleCodes);
      if ('problem' in roles) return { ok: false, problem: roles.problem };

      const { providerName, additionalRoleCodes: _codes, tags, ...columns } = details;
      transaction
        .update(machine)
        .set({
          ...columns,
          providerId: providerName && findOrAddProvider(transaction, providerName),
          lifecycle: findNextLifecycle(target, mainRole?.code, { kind: details.kind, mainRoleCode: mainRole?.code }),
        })
        .where(eq(machine.id, machineId))
        .run();
      if (details.isHomeGateway && !target.isHomeGateway) startWatchingHome(transaction, target, actor);
      if (!details.isHomeGateway && target.isHomeGateway) leaveHome(transaction, target);
      transaction.delete(machineRole).where(eq(machineRole.machineId, machineId)).run();
      roles.ids.forEach((roleId) => transaction.insert(machineRole).values({ machineId, roleId }).run());
      transaction.delete(machineTag).where(eq(machineTag.machineId, machineId)).run();
      for (const name of new Set(tags)) {
        transaction
          .insert(machineTag)
          .values({ machineId, tagId: findOrAddTag(transaction, name) })
          .run();
      }
      recordEvent(transaction, {
        machineId,
        type: 'machine_changed',
        message: describeChanges(listChanges(before, details)),
        actor,
      });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

type Machine = typeof machine.$inferSelect;

/** Why a machine cannot become something else than it was entered as, or null. */
export function findKindChangeProblem(
  database: Reader,
  target: Machine,
  mainRoleCode: string | undefined,
  kind: MachineDetails['kind'],
): string | null {
  const problem = findKindProblem({ kind, hosting: target.hosting, isCentral: target.isCentral });
  if (problem) return problem;
  if (isServer(kind)) {
    return mainRoleCode || target.lifecycle === 'unassigned'
      ? null
      : 'A server has a main role and an identifier, and this one has none. Add the server as a new machine';
  }
  const label = machineKindLabels[kind];
  if (target.lifecycle === 'awaiting_ip') return `This is an order for a server. Cancel it, then add the ${label}`;
  if (
    target.lifecycle === 'bootstrapping' ||
    target.manageLevel === 'manage' ||
    listAccess(database, target.id).some(isUsable)
  ) {
    return `Fleet logs in to this machine, so it is a server. Its type cannot be "${label}"`;
  }
  if (target.isHomeGateway) return 'This machine is the home gateway, so it is a server. Turn that off first';
  if (isHostRole(mainRoleCode)) return `Its main role is a server operating system, so its type cannot be "${label}"`;
  return kind === 'sftp' && mainRoleCode !== storageRoleCode
    ? 'SFTP storage has the main role for storage and backups. Change the role first'
    : null;
}

/** The answers to "What is it?" that `updateMachine` accepts for this machine, with the one that it has. */
export function listPossibleKinds(database: Reader, target: Machine): MachineDetails['kind'][] {
  const mainRoleCode = readRole(database, target.primaryRoleId)?.code;
  const possible = kindsToAdd.filter(
    (kind) => kind === target.kind || findKindChangeProblem(database, target, mainRoleCode, kind) === null,
  );
  return [...new Set([...possible, target.kind])];
}

/** A hidden flag has no owner who could correct it, and would still count, such as for what may run on a machine. */
const resetHiddenFlags = ({ hosting }: Pick<Machine, 'hosting'>, details: MachineDetails): MachineDetails => ({
  ...details,
  alwaysOn: details.alwaysOn || !hasField('alwaysOn', { kind: details.kind, hosting }),
  acceptsNewServices: details.acceptsNewServices && hasField('acceptsNewServices', { kind: details.kind, hosting }),
});

/** Refuses what means nothing for such a machine. Another value from before its kind was changed stays and is not shown. */
function findFieldProblem(
  { hosting }: Pick<Machine, 'hosting'>,
  before: MachineDetails,
  details: MachineDetails,
): string | null {
  const { kind } = details;
  const field = (Object.keys(details) as DetailField[]).find(
    (name) => !hasField(name, { kind, hosting }) && !isSameDetail(name, before, details),
  );
  return field ? `${detailLabel(field)} does not apply to this machine` : null;
}

const describeOtherGateway = ({ name }: Pick<Machine, 'name'>) =>
  `${name ?? 'Another machine'} is the home gateway at this location. Turn that off there first`;

/** Fleet reaches the gateway over the tailnet, and the rest of the home through it. Each location is one home with one gateway. */
function findGatewayProblem(database: Reader, target: Machine): string | null {
  const { id: machineId } = target;
  const other = findOtherGateway(database, target);
  if (other) return describeOtherGateway(other);
  const isOnTailnet = database
    .select({ id: machineAddress.id })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get();
  return isOnTailnet ? null : 'The home gateway must be on your tailnet. Let this machine join it first';
}

/**
 * What Fleet never sets up has nothing left to do, so it is active. When a new kind or main role makes it a machine that
 * Fleet can set up, it is a draft again, unless Fleet had set it up before.
 */
function findNextLifecycle(
  { kind, lifecycle, manageLevel }: Machine,
  mainRoleCode: string | undefined,
  next: { kind: Machine['kind']; mainRoleCode: string | undefined },
): MachineLifecycle {
  const wasExcluded = findSetupExclusion(kind, mainRoleCode ?? null) !== null;
  const isExcluded = findSetupExclusion(next.kind, next.mainRoleCode ?? null) !== null;
  if (isExcluded && (lifecycle === 'draft' || lifecycle === 'failed')) return 'active';
  if (wasExcluded && !isExcluded && lifecycle === 'active' && manageLevel !== 'manage') return 'draft';
  return lifecycle;
}

const readRole = (database: Reader, id: string | null) =>
  id === null ? undefined : database.select().from(role).where(eq(role.id, id)).get();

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
    if (code === centralRoleCode) return { problem: `${found.name} is only for the Fleet host` };
    ids.push(found.id);
  }
  return { ids };
}

export function findOrAddProvider(transaction: Transaction, name: string): string {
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
export function assignMachine(
  database: Database,
  input: MachineAssignment,
  actor: string,
  /** Part of the same change. */
  onNewIdentifier: (transaction: Transaction) => void = () => undefined,
): ChangeResult {
  return database.transaction(
    (transaction) => {
      const found = findUnchanged(transaction, input);
      if ('problem' in found) return { ok: false, problem: `${found.problem}. Reload the page` };
      const outcome = applyAssignment(transaction, found.target, input);
      if ('problem' in outcome) return { ok: false, problem: outcome.problem };
      if (found.target.isHomeGateway && found.target.locationId !== input.locationId) {
        leaveHome(transaction, found.target);
        startWatchingHome(transaction, { ...found.target, locationId: input.locationId }, actor);
      }
      const message = describeChanges(outcome.changes);
      recordEvent(transaction, { machineId: input.machineId, type: 'machine_changed', message, actor });
      const { newIdentifier } = input;
      if (newIdentifier && newIdentifier !== found.target.identifier) onNewIdentifier(transaction);
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}

/** The part of `assignMachine` for a transaction that does more. Changes nothing when it gives a problem. */
export function applyAssignment(
  transaction: Transaction,
  target: Machine,
  {
    primaryRoleId,
    locationId,
    newIdentifier: wantedIdentifier,
  }: Omit<MachineAssignment, 'machineId' | 'seenUpdatedAt'>,
): { changes: FieldChange[] } | { problem: string } {
  const { id: machineId } = target;
  // Back to the role and location that a kept identifier was made for, the suggested one is the machine's own.
  const newIdentifier = wantedIdentifier === target.identifier ? null : wantedIdentifier;
  const findLocation = (id: string | null) =>
    id === null ? undefined : transaction.select().from(location).where(eq(location.id, id)).get();
  const [oldRole, newRole] = [readRole(transaction, target.primaryRoleId), readRole(transaction, primaryRoleId)];
  const hasNoRole = target.kind === 'network_device' && target.primaryRoleId === null;
  const [oldLocation, newLocation] = [findLocation(target.locationId), findLocation(locationId)];
  if ((primaryRoleId !== null && !newRole) || !newLocation) {
    return { problem: 'This role or location no longer exists. Reload the page' };
  }
  if ((!oldRole && !hasNoRole) || !oldLocation) {
    return { problem: 'This machine has no role and location yet' };
  }
  // SFTP storage from before its role was fixed can have another one.
  const isToStorage = target.kind === 'sftp' && newRole?.code === storageRoleCode;
  if (!isServer(target.kind) && newRole?.id !== oldRole?.id && !isToStorage) {
    return { problem: `The role of ${machineKindLabels[target.kind]} cannot be changed` };
  }
  if (target.lifecycle === 'bootstrapping' && findSetupExclusion(target.kind, newRole?.code ?? null)) {
    return { problem: 'Fleet is setting up this machine. Wait until the setup has finished' };
  }
  // It would still change the machine, which Fleet may then only watch.
  const isExcluded = findSetupExclusion(target.kind, newRole?.code ?? null) !== null;
  // Its setup could then not take back its keys. The way to it depends on the location too.
  const wasTrueNas = isTrueNas(oldRole?.code ?? null);
  if ((wasTrueNas || (isExcluded && newRole?.id !== oldRole?.id)) && hasJobAhead(transaction, machineId)) {
    return { problem: 'A job for this machine is waiting or running. Wait until it has finished, or cancel it' };
  }
  if (!newRole && !hasNoRole) return { problem: 'Choose what the machine is for' };
  if (!newRole && newIdentifier) return { problem: 'A machine without a role has no identifier' };
  if ((newRole?.code === centralRoleCode) !== target.isCentral) {
    return { problem: 'The management role is the main role of the Fleet host, and only of the Fleet host' };
  }
  if (newRole?.id === oldRole?.id && newLocation.id === oldLocation.id) {
    return { problem: 'Neither the role nor the location has changed' };
  }
  const otherGateway = target.isHomeGateway && findOtherGateway(transaction, { id: machineId, locationId });
  if (otherGateway) return { problem: describeOtherGateway(otherGateway) };
  const problem =
    findLocationProblem(transaction, newLocation) ??
    (newRole &&
      (newIdentifier === null
        ? findNumberProblem(transaction, { role: newRole, location: newLocation, sequence: target.sequence })
        : findIdentifierProblem(transaction, {
            identifier: newIdentifier,
            name: target.name,
            role: newRole,
            location: newLocation,
          })));
  if (problem) return { problem };

  transaction.update(location).set({ inUse: true }).where(eq(location.id, newLocation.id)).run();
  if (newRole) {
    transaction
      .delete(machineRole)
      .where(and(eq(machineRole.machineId, machineId), eq(machineRole.roleId, newRole.id)))
      .run();
  }
  transaction
    .update(machine)
    .set({
      primaryRoleId,
      locationId,
      lifecycle: findNextLifecycle(target, oldRole?.code, { kind: target.kind, mainRoleCode: newRole?.code }),
      ...(newIdentifier && { identifier: newIdentifier, sequence: splitIdentifier(newIdentifier).sequence }),
    })
    .where(eq(machine.id, machineId))
    .run();
  releaseUnusedLocations(transaction, target);
  const oldIdentifier = target.identifier ?? 'none';
  const changes = [
    { label: 'Role', before: oldRole?.name ?? 'none', after: newRole?.name ?? 'none' },
    { label: 'Location', before: oldLocation.city, after: newLocation.city },
    { label: 'Identifier', before: oldIdentifier, after: newIdentifier ?? oldIdentifier },
  ].filter(({ before, after }) => before !== after);
  return { changes };
}
