import { and, desc, eq, gt, inArray, isNotNull } from 'drizzle-orm';
import { isUsedForEmail, type DnsSave, type Move } from '../../shared';
import type { Reader } from '../database/connection';
import { dnsChange, dnsRecord, domain, machine } from '../database/schema';
import { formatMoment } from '../formatMoment';
import { findAliasLoop, findConflict } from './findConflict';
import { machineNamePurpose } from './machineNames';
import { describeValue, findOtherTtls, isAddressType, isUnchanged, wholeName } from './planRecords';
import { isBeingUndone, isSaveUnfinished } from '../jobs/runningJobs';
import { listOthers, outsideProblem } from './planPointing';
import { findOwners, readAddresses } from './recordAddresses';
import { listSiblings } from './siblings';
import { savedRecordSchema, type SavedRecord } from './savedRecord';

/** For each domain, so that a busy one does not hide another. Older changes stay in the database. */
const shownChanges = 60;
/** How the reason of an undo begins. */
export const undoPrefix = 'Undo: ';

const selectChanges = (database: Reader) =>
  database
    .select({ change: dnsChange, domainName: domain.name, isManaged: domain.managed })
    .from(dnsChange)
    .innerJoin(domain, eq(dnsChange.domainId, domain.id))
    .$dynamic();

const parseChange = ({ change, ...ofDomain }: ReturnType<ReturnType<typeof selectChanges>['all']>[number]) => ({
  ...change,
  ...ofDomain,
  before: change.before === null ? null : savedRecordSchema.parse(change.before),
  after: change.after === null ? null : savedRecordSchema.parse(change.after),
});
type SavedChange = ReturnType<typeof parseChange>;

/** Everything that was saved at once, in the order in which it was made. */
export const listSave = (database: Reader, saveId: string): SavedChange[] =>
  selectChanges(database).where(eq(dnsChange.saveId, saveId)).orderBy(dnsChange.changedAt).all().map(parseChange);

export const isEmailSave = (changes: readonly SavedChange[]) =>
  changes.some(({ before, after }) => [before, after].some((record) => record !== null && isUsedForEmail(record)));

/** What is in the same entries now, and was not changed by this save. */
export const listSiblingsOfSave = (database: Reader, changes: readonly SavedChange[]) => {
  const made = changes.filter(({ result }) => result === 'succeeded');
  return listSiblings(
    database,
    made.map(({ dnsRecordId, before, after }) => ({ recordId: dnsRecordId ?? '', before, after })),
  );
};

/** Whether Fleet changed a record after this moment. */
const isChangedSince = (database: Reader, { id }: { id: string }, madeAt: Date) => {
  return Boolean(
    database
      .select({ id: dnsChange.id })
      .from(dnsChange)
      .where(and(eq(dnsChange.dnsRecordId, id), eq(dnsChange.result, 'succeeded'), gt(dnsChange.changedAt, madeAt)))
      .limit(1)
      .get(),
  );
};

/** Whether the machine that a record followed still has its address. True for a record that followed none. */
function hasAddressStill(database: Reader, { type, content, link }: SavedRecord) {
  if (!link?.machineId || !isAddressType(type)) return true;
  return findOwners(readAddresses(database), { type, name: '', content }).some(
    ({ address }) => address.machineId === link.machineId && address.status === 'active',
  );
}

/** Why everything that was saved at once cannot be put back, or null. */
export function findUndoProblem(database: Reader, changes: readonly SavedChange[]): string | null {
  const made = changes.filter(({ result }) => result === 'succeeded');
  const saveId = changes[0]?.saveId;
  if (saveId && isSaveUnfinished(database, saveId)) return 'The job that makes it has not ended yet';
  if (saveId && isBeingUndone(database, saveId)) return 'A job is undoing it already';
  if (changes.some(({ result }) => result === 'pending')) {
    return 'Fleet does not know yet whether this was made. Choose "Read now" first';
  }
  if (made.length === 0) return 'Nothing was changed';
  if (made.some((change) => change.saveId === null)) return 'It was made before Fleet could undo changes';
  if (made.some(({ isManaged }) => !isManaged)) return 'Fleet does not manage this domain any more';
  if (made.some(({ before, after }) => (after ?? before)?.link?.purpose === machineNamePurpose)) {
    return 'The names of machines follow the machine';
  }
  const siblings = listSiblingsOfSave(database, made);
  if (siblings.some(({ outside }) => outside !== null)) return outsideProblem;
  const madeAt = new Date(Math.max(...made.map(({ changedAt }) => changedAt.getTime())));
  // One that was found at the provider and taken over has no change in the history.
  const added = new Set(siblings.filter(({ createdAt }) => createdAt > madeAt));
  for (const { before, after } of made) {
    const link = (before ?? after)?.link;
    // Putting this one back would then send visitors to two machines, or leave a record that was added to it.
    const inTheWay = siblings.filter(
      (row) =>
        row.groupId === link?.groupId &&
        (before ? row.machineId !== link.machineId || row.reach !== link.reach : added.has(row)),
    );
    if (inTheWay.some((row) => added.has(row) || isChangedSince(database, row, madeAt))) {
      return 'Another record of this name was added or changed since then';
    }
    // This save ended a move that was cut off. An address from outside follows no machine, and may come back.
    const others = [
      ...inTheWay,
      ...made.flatMap(({ before: other }) =>
        other?.link && isAddressType(other.type) && other.name === before?.name ? other.link : [],
      ),
    ];
    const wasSplit = others.some(
      ({ groupId, machineId, reach }) =>
        groupId === link?.groupId &&
        machineId !== null &&
        link.machineId !== null &&
        (machineId !== link.machineId || reach !== link.reach),
    );
    if (before && isAddressType(before.type) && wasSplit) {
      return 'Before this, the records of this name did not lead to the same place';
    }
    if (before && !hasAddressStill(database, before))
      return `The machine does not have the address ${before.content} any more`;
  }
  const ownIds = made.flatMap(({ dnsRecordId }) => dnsRecordId ?? []);
  for (const { dnsRecordId, domainId, domainName, before, after } of made) {
    const findOthers = () => listOthers(database, domainId, ownIds);
    // A record that comes back, or gets its earlier name back, can find something else there.
    if (before && isAddressType(before.type) && before.name !== after?.name) {
      const isTaken = findOthers().some(
        ({ type, name, groupId }) =>
          isAddressType(type) && name === before.name && (groupId === null || groupId !== before.link?.groupId),
      );
      if (isTaken) return 'The name has another entry by now';
    }
    if (after === null) {
      const conflict =
        before &&
        (findConflict(domainName, before, findOthers()) ??
          findAliasLoop(database, { domainName, record: before, exceptIds: ownIds }));
      if (conflict) return conflict;
      continue;
    }
    const row = dnsRecordId ? database.select().from(dnsRecord).where(eq(dnsRecord.id, dnsRecordId)).get() : undefined;
    const hasOtherTtl = before !== null && before.ttl !== after.ttl && row?.ttl !== after.ttl;
    if (!row || row.owner !== 'fleet' || !isUnchanged(row, after) || hasOtherTtl)
      return 'It was changed again since then';
    if (row.outside) return outsideProblem;
  }
  return null;
}

/** The undo of an undo makes the move again. */
const isPointingBack = (reason: string) => reason.split(undoPrefix).length % 2 === 0;

/** A move is a change after which a record follows another machine. */
export function readMove(database: Reader, saveId: string): Move | null {
  const changes = listSave(database, saveId);
  const moved = changes.find(({ before, after, result }) => {
    if (result === 'failed') return false;
    const [from, to] = [before?.link?.machineId, after?.link?.machineId];
    return Boolean(from) && Boolean(to) && from !== to;
  });
  // Pointing back is no move to offer that for: it would lead to the machine that the owner just left.
  if (!moved?.before || isPointingBack(moved.reason ?? '')) return null;
  const machineId = moved.before.link?.machineId ?? '';
  return {
    name: wholeName(moved.domainName, moved.before),
    saveId,
    machineName: database.select().from(machine).where(eq(machine.id, machineId)).get()?.name ?? 'the machine before',
    problem: findUndoProblem(database, changes),
  };
}

/** The last change of these records, when it was a move that can be undone. */
export function findLastMove(database: Reader, recordIds: string[]): Move | null {
  const last = database
    .select({ saveId: dnsChange.saveId })
    .from(dnsChange)
    .where(and(inArray(dnsChange.dnsRecordId, recordIds), eq(dnsChange.result, 'succeeded')))
    .orderBy(desc(dnsChange.changedAt))
    .limit(1)
    .get();
  const move = last?.saveId ? readMove(database, last.saveId) : null;
  return move?.problem === null ? move : null;
}

/** What was changed in these domains, newest first. A save is there once and whole, also when it changed several. */
export function readHistory(database: Reader, domainIds: readonly string[]): DnsSave[] {
  const recent = domainIds
    .flatMap((domainId) =>
      selectChanges(database)
        .where(eq(dnsChange.domainId, domainId))
        .orderBy(desc(dnsChange.changedAt))
        .limit(shownChanges)
        .all(),
    )
    .map(parseChange)
    .toSorted((first, second) => second.changedAt.getTime() - first.changedAt.getTime());
  const saveIds = [...new Set(recent.flatMap(({ saveId }) => saveId ?? []))];
  const together = selectChanges(database)
    .where(and(isNotNull(dnsChange.saveId), inArray(dnsChange.saveId, saveIds)))
    .orderBy(dnsChange.changedAt)
    .all()
    .map(parseChange);
  const groups = new Map<string, SavedChange[]>();
  for (const change of recent) {
    const key = change.saveId ?? change.id;
    if (!groups.has(key)) {
      groups.set(key, change.saveId === null ? [change] : together.filter(({ saveId }) => saveId === key));
    }
  }
  return [...groups].flatMap(([key, changes]): DnsSave[] => {
    const [first] = changes;
    if (!first) return [];
    return [
      {
        key,
        saveId: first.saveId,
        domainNames: [...new Set(changes.map(({ domainName }) => domainName))],
        reason: first.reason ?? 'Changed',
        actor: first.actor,
        changedAt: formatMoment(first.changedAt),
        changes: changes.flatMap(({ id, domainName, before, after, result }) => {
          const record = after ?? before;
          if (!record) return [];
          return [
            {
              key: id,
              type: record.type,
              name: wholeName(domainName, record),
              formerName: before && before.name !== record.name ? wholeName(domainName, before) : null,
              before: before && describeValue(before),
              after: after && describeValue(after),
              ttls: findOtherTtls(before, after),
              result,
            },
          ];
        }),
        undoProblem: findUndoProblem(database, changes),
        isForEmail: isEmailSave(changes),
      },
    ];
  });
}
