import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import {
  isUsedForEmail,
  publicWebRoles,
  type AddressUpdates,
  type ChangeResult,
  type OtherRecordInput,
  type OutdatedRecord,
  type Pointing,
  type PointTarget,
  type RecordsToDelete,
  type UndoRequest,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { dnsRecord, domain, machine, machineRole, role } from '../database/schema';
import { queueRecordsSave, queueServiceCheck } from '../jobs/changeJobs';
import type { PlannedChange, RecordsSave } from './recordsSave';
import { emailProblem, findManagedRows } from './changeDomains';
import { findAliasLoop, findConflict } from './findConflict';
import { findUndoProblem, isEmailSave, listSave, listSiblingsOfSave, undoPrefix } from './history';
import { isDecisionWaiting } from './laterDecisions';
import { normalizeAddress } from '../machines/addressScope';
import { machineNamePurpose } from './machineNames';
import {
  findManagedDomain,
  findSeenRows,
  goneProblem,
  listOthers,
  notManagedProblem,
  planPointing,
} from './planPointing';
import { wholeName } from './planRecords';
import { findWantedAddress, readAddresses } from './recordAddresses';
import { listSiblingsOf } from './siblings';
import { noLink, savedRecordOf, type SavedRecord } from './savedRecord';

// What the owner changes on the page Domains. Each function checks it, and queues the job that does it.

type JobQueued = ChangeResult<{ jobId: string }>;

const inTransaction = (database: Database, change: (transaction: Transaction) => JobQueued): JobQueued =>
  database.transaction(change, { behavior: 'immediate' });

const queueSave = (transaction: Transaction, save: Omit<RecordsSave, 'saveId'>): JobQueued => ({
  ok: true,
  jobId: queueRecordsSave(transaction, { saveId: randomUUID(), ...save }),
});

/** The machines that a name can point at, or that a service can run on. */
export function listPointTargets(database: Reader): PointTarget[] {
  const addresses = readAddresses(database);
  const otherRoles = database
    .select({ machineId: machineRole.machineId, code: role.code })
    .from(machineRole)
    .innerJoin(role, eq(machineRole.roleId, role.id))
    .all();
  return database
    .select({ machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .orderBy(machine.name)
    .all()
    .flatMap(({ machine: { id, name, lifecycle }, mainRoleCode }): PointTarget[] => {
      if (name === null || lifecycle === 'retired') return [];
      const roleCodes = [mainRoleCode, ...otherRoles.flatMap((row) => (row.machineId === id ? row.code : []))];
      return [
        {
          id,
          name,
          mainRoleCode,
          servesPublicSites: roleCodes.some((code) => code !== null && publicWebRoles.includes(code)),
          addresses: addresses.flatMap(({ address }) => {
            const { scope, status, family, label, isPrimary } = address;
            const isUsable = address.machineId === id && status === 'active';
            if (!isUsable || (scope !== 'public' && scope !== 'tailnet')) return [];
            const reach = scope === 'tailnet' ? ('tailnet' as const) : ('internet' as const);
            return [{ id: address.id, address: address.address, family, reach, label, isPrimary }];
          }),
        },
      ];
    });
}

/** Has the worker ask the machine for the service, before anything changes in DNS. */
export const startServiceCheck = (database: Database, input: Pointing): JobQueued =>
  inTransaction(database, (transaction) => {
    const planned = planPointing(transaction, input);
    if (!planned.ok) return planned;
    const { name, targets, current } = planned.plan;
    const { domainId, machineId, runsOnMachineId } = input;
    const check = { domainId, name, machineId, runsOnMachineId, targets, current };
    return { ok: true, jobId: queueServiceCheck(transaction, check) };
  });

export const pointName = (database: Database, input: Pointing, actor: string): JobQueued =>
  inTransaction(database, (transaction) => {
    const planned = planPointing(transaction, input);
    if (!planned.ok) return planned;
    const { name, changes, changesNothing } = planned.plan;
    // A job that would still move it is a reason to say again where it stays.
    if (changesNothing && !isDecisionWaiting(transaction, { changes, coversNames: true })) {
      return { ok: false, problem: `${name} already points there, so nothing changes` };
    }
    const target = transaction.select().from(machine).where(eq(machine.id, input.machineId)).get();
    return queueSave(transaction, {
      reason: `Point ${name} at ${target?.name ?? 'a machine'}`,
      actor,
      changes,
      coversNames: true,
    });
  });

export const saveOtherRecord = (database: Database, input: OtherRecordInput, actor: string): JobQueued =>
  inTransaction(database, (transaction) => {
    const { domainId, seen, type, name, content, prio, ttl, isEmailConfirmed } = input;
    const target = findManagedDomain(transaction, domainId);
    if (!target) return { ok: false, problem: notManagedProblem };
    const found = findSeenRows(transaction, target, seen ? [seen] : []);
    if ('problem' in found) return { ok: false, problem: found.problem };
    const [row] = found.rows;
    if (row && (row.type !== type || row.purpose === machineNamePurpose)) return { ok: false, problem: goneProblem };
    const before = row ? savedRecordOf(row) : null;
    const after: SavedRecord = { type, name, content, ttl, prio, link: before?.link ?? noLink };
    if (!isEmailConfirmed && [before, after].some((record) => record && isUsedForEmail(record))) {
      return { ok: false, problem: emailProblem };
    }
    const exceptIds = row ? [row.id] : [];
    const conflict =
      findConflict(target.name, after, listOthers(transaction, domainId, exceptIds)) ??
      findAliasLoop(transaction, { domainName: target.name, record: after, exceptIds });
    if (conflict) return { ok: false, problem: conflict };
    const recordId = row?.id ?? randomUUID();
    const reason = `${row ? 'Change' : 'Add'} the ${type} record of ${wholeName(target.name, after)}`;
    const change = { domainId, recordId, seen: before, saved: before, after };
    return queueSave(transaction, { reason, actor, changes: [change] });
  });

export const deleteRecords = (
  database: Database,
  { records, isEmailConfirmed }: RecordsToDelete,
  actor: string,
): JobQueued =>
  inTransaction(database, (transaction) => {
    const managed = findManagedRows(
      transaction,
      records.map(({ recordId }) => recordId),
    );
    if (!managed) return { ok: false, problem: goneProblem };
    const found = findSeenRows(transaction, managed.domain, records, { mayDelete: true });
    if ('problem' in found) return { ok: false, problem: found.problem };
    const [first] = found.rows;
    if (!first || found.rows.some(({ purpose }) => purpose === machineNamePurpose)) {
      return { ok: false, problem: goneProblem };
    }
    if (!isEmailConfirmed && found.rows.some(isUsedForEmail)) return { ok: false, problem: emailProblem };
    const changes = found.rows.map((row) => {
      const seen = savedRecordOf(row);
      return {
        domainId: row.domainId,
        recordId: row.id,
        seen,
        saved: seen,
        after: null,
        ...(row.owner === 'external' && { isForeign: true }),
      };
    });
    if (listSiblingsOf(transaction, changes).length > 0) return { ok: false, problem: goneProblem };
    return queueSave(transaction, {
      reason: `Delete ${wholeName(managed.domain.name, first)}`,
      actor,
      changes,
      coversNames: true,
    });
  });

/** Puts back everything that was saved at once. That is a change like any other, so it can be undone too. */
export const undoSave = (database: Database, { saveId, isEmailConfirmed }: UndoRequest, actor: string): JobQueued =>
  inTransaction(database, (transaction) => {
    const save = listSave(transaction, saveId);
    const problem = findUndoProblem(transaction, save);
    if (problem) return { ok: false, problem };
    if (!isEmailConfirmed && isEmailSave(save)) return { ok: false, problem: emailProblem };
    const changes = save
      .filter(({ result }) => result === 'succeeded')
      .map(({ dnsRecordId, domainId, before, after }) => ({
        domainId,
        // A deleted record comes back as a new one.
        recordId: dnsRecordId ?? randomUUID(),
        seen: after,
        saved: after,
        after: before,
      }));
    // Records of the same entries that stay are in the job too, so that it sees when one has changed in between.
    const stay = listSiblingsOfSave(transaction, save).map((row) => {
      const values = savedRecordOf(row);
      return { domainId: row.domainId, recordId: row.id, seen: values, saved: values, after: values };
    });
    const reason = `${undoPrefix}${save[0]?.reason ?? ''}`;
    return queueSave(transaction, { reason, actor, changes: [...changes, ...stay], coversNames: true, undoes: saveId });
  });

/** The records whose machine has another address by now, in all managed domains. */
export function listOutdatedRecords(database: Reader): OutdatedRecord[] {
  const known = readAddresses(database);
  return database
    .select({ record: dnsRecord, domainName: domain.name })
    .from(dnsRecord)
    .innerJoin(domain, eq(dnsRecord.domainId, domain.id))
    .where(eq(domain.managed, true))
    .orderBy(domain.name, dnsRecord.name, dnsRecord.type)
    .all()
    .flatMap(({ record, domainName }): OutdatedRecord[] => {
      const { id: recordId, type, content, owner, outside, machineId } = record;
      const newAddress = owner === 'fleet' && !outside ? findWantedAddress(known, record) : null;
      if (machineId === null || newAddress === null || newAddress === normalizeAddress(content)) return [];
      const machineName = known.find(({ address }) => address.machineId === machineId)?.machineName ?? '';
      const name = wholeName(domainName, record);
      return [{ recordId, type, name, domainName, machineId, machineName, content, newAddress }];
    });
}

/** Changes every record that still has an earlier address, in one job. */
export const updateAddresses = (database: Database, { records }: AddressUpdates, actor: string): JobQueued =>
  inTransaction(database, (transaction) => {
    const outdated = listOutdatedRecords(transaction);
    const changes = records.flatMap(({ recordId, newAddress }): PlannedChange[] => {
      const isWanted = outdated.some((record) => record.recordId === recordId && record.newAddress === newAddress);
      const row = isWanted ? transaction.select().from(dnsRecord).where(eq(dnsRecord.id, recordId)).get() : undefined;
      if (!row) return [];
      const seen = savedRecordOf(row);
      return [{ domainId: row.domainId, recordId, seen, saved: seen, after: { ...seen, content: newAddress } }];
    });
    if (changes.length < records.length) {
      return { ok: false, problem: 'The addresses or records have changed since you loaded the page. Reload the page' };
    }
    const reason = 'Update records to the new addresses of machines';
    return queueSave(transaction, { reason, actor, changes, followsAddresses: true });
  });
