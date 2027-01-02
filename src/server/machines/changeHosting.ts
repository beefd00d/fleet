import { and, eq } from 'drizzle-orm';
import {
  describeHosting,
  detailLabel,
  hostingKindLabels,
  listKindsAt,
  machineKindLabels,
  needsPublicAddress,
  type ChangeResult,
  type HostingChange,
  type HostingKind,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsRecord, job, machine, machineAddress } from '../database/schema';
import { machineNamePurpose } from '../dns/machineNames';
import { recordEvent } from '../events/events';
import { leaveHome } from '../home/homesWithoutGateway';
import { nothingDetected } from './addresses';
import { applyAssignment, describeChanges, findKindChangeProblem, findUnchanged } from './changeMachine';
import { readMainRoleCode } from './mainRole';

type Machine = typeof machine.$inferSelect;

const startAgain = 'Reinstall its system so nothing of that is left, and add it as a new machine with a different name';

/**
 * Why "Is it rented or at home?" cannot be corrected any more, or null. The names in DNS, the firewall and public SSH follow
 * from the answer, so it stays once Fleet has done anything with the machine.
 */
export function findHostingChangeProblem(database: Reader, target: Machine): string | null {
  const { id: machineId, lifecycle, isCentral, tailnetName } = target;
  const place = describeHosting(target).toLowerCase();
  if (isCentral) return 'This is the Fleet host, and only the installer settings decide how it is treated';
  if (lifecycle === 'awaiting_ip') {
    return 'This is an order for a rented machine. Cancel it, then add the machine at home';
  }
  const hasJob = database.select({ id: job.id }).from(job).where(eq(job.machineId, machineId)).get();
  if (hasJob || (lifecycle !== 'draft' && lifecycle !== 'active')) {
    return `Fleet has already worked on this machine as one that is ${place}. ${startAgain}`;
  }
  const hasNames = database
    .select({ id: dnsRecord.id })
    .from(dnsRecord)
    .where(and(eq(dnsRecord.machineId, machineId), eq(dnsRecord.purpose, machineNamePurpose)))
    .get();
  if (hasNames) return `Fleet has already created DNS names for this machine as one that is ${place}. ${startAgain}`;
  const isOnTailnet = database
    .select({ id: machineAddress.id })
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.scope, 'tailnet')))
    .get();
  if (isOnTailnet || tailnetName !== null) {
    return `This machine is already on your tailnet, as one that is ${place}. ${startAgain}`;
  }
  return null;
}

/** Private addresses are in the owner's network at home, and in the provider's elsewhere. */
function moveAddresses(transaction: Transaction, machineId: string, hosting: HostingKind) {
  const [before, after] = hosting === 'home' ? (['private', 'lan'] as const) : (['lan', 'private'] as const);
  transaction
    .update(machineAddress)
    .set({ scope: after, evidence: null })
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.scope, before)))
    .run();
}

function findPublicAddressProblem(database: Reader, target: Machine, next: HostingChange): string | null {
  if (!needsPublicAddress(next)) return null;
  const publicAddress = database
    .select({ id: machineAddress.id })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, target.id),
        eq(machineAddress.scope, 'public'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get();
  return publicAddress
    ? null
    : 'Fleet reaches a rented server over the internet. First add its public address on the Addresses tab';
}

/** Corrects where a machine is, with the kind, the location and the identifier that follow from it. Before Fleet has touched it. */
export function changeHosting(database: Database, input: HostingChange, actor: string): ChangeResult {
  const { machineId, hosting, kind, locationId, newIdentifier } = input;
  return database.transaction(
    (transaction) => {
      const found = findUnchanged(transaction, input);
      if ('problem' in found) return { ok: false, problem: `${found.problem}. Reload the page` };
      const { target } = found;
      if (hosting === target.hosting) {
        return { ok: false, problem: `This machine is already ${describeHosting(target).toLowerCase()}` };
      }
      const isMoving = locationId !== target.locationId;
      const problem =
        findHostingChangeProblem(transaction, target) ??
        (listKindsAt(hosting, target.kind).includes(kind)
          ? null
          : `${machineKindLabels[kind]} does not fit a machine that is ${hostingKindLabels[hosting].toLowerCase()}`) ??
        findKindChangeProblem(
          transaction,
          { ...target, hosting },
          readMainRoleCode(transaction, machineId) ?? undefined,
          kind,
        ) ??
        findPublicAddressProblem(transaction, target, input) ??
        (newIdentifier && !isMoving ? 'The identifier changes only together with the location' : null);
      if (problem) return { ok: false, problem };
      const assignment = isMoving
        ? applyAssignment(
            transaction,
            // It is no gateway any more after this.
            { ...target, isHomeGateway: false },
            { primaryRoleId: target.primaryRoleId, locationId, newIdentifier },
          )
        : { changes: [] };
      if ('problem' in assignment) return { ok: false, problem: assignment.problem };

      transaction
        .update(machine)
        // The lookup of an address says nothing about a home.
        .set({ hosting, kind, isHomeGateway: false, ...(hosting === 'home' && nothingDetected) })
        .where(eq(machine.id, machineId))
        .run();
      leaveHome(transaction, target);
      moveAddresses(transaction, machineId, hosting);
      const changes = [
        { label: 'Hosting', before: describeHosting(target), after: describeHosting({ hosting, kind }) },
        { label: detailLabel('kind'), before: machineKindLabels[target.kind], after: machineKindLabels[kind] },
        ...assignment.changes,
      ].filter(({ before, after }) => before !== after);
      recordEvent(transaction, { machineId, type: 'machine_changed', message: describeChanges(changes), actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
}
