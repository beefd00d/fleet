import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { and, eq, inArray } from 'drizzle-orm';
import {
  recordTypeOfFamily,
  type AddressChoice,
  type AddressFamily,
  type Pointing,
  type SeenRecord,
} from '../../shared';
import type { Reader } from '../database/connection';
import { dnsRecord, domain, machine } from '../database/schema';
import type { PlannedChange } from './applyChanges';
import { findConflict } from './findConflict';
import { findTakeOverProblem } from './takeOver';
import { machineNamePurpose } from './machineNames';
import { isAddressType, seenValuesOf, wholeName, type ManagedRecord } from './planRecords';
import { readAddresses } from './recordAddresses';
import { recordTtlSeconds, savedRecordOf, type SavedRecord } from './savedRecord';

export const goneProblem = 'This record is not as you saw it any more. Load the page again';
export const outsideProblem = 'This record was changed outside Fleet. Choose first which value stays';
const longestWholeName = 253;
const families: readonly AddressFamily[] = ['ipv4', 'ipv6'];

export interface PointingPlan {
  /** The whole name. */
  name: string;
  /** Everything in the entry. A record that stays is there too, so that a job sees when it has changed in between. */
  changes: PlannedChange[];
  changesNothing: boolean;
  /** Where the name points afterwards. */
  targets: { family: AddressFamily; address: string }[];
  /** Where it points now. Empty for a new name. */
  current: { family: AddressFamily; address: string }[];
}

/** The rows that the owner saw, when nothing about them is open. Fleet may change only its own, and delete an address of others. */
export function findSeenRows(
  database: Reader,
  { id: domainId, name: domainName }: { id: string; name: string },
  seen: readonly SeenRecord[],
  { mayDelete = false }: { mayDelete?: boolean } = {},
): { rows: ManagedRecord[] } | { problem: string } {
  const ids = seen.map(({ recordId }) => recordId);
  const rows = database
    .select()
    .from(dnsRecord)
    .where(and(inArray(dnsRecord.id, ids), eq(dnsRecord.domainId, domainId)))
    .orderBy(dnsRecord.type)
    .all();
  const isAsSeen = seen.every(({ recordId, ttl, ...values }) =>
    rows.some(
      (row) =>
        row.id === recordId &&
        (row.owner === 'fleet' || (mayDelete && isAddressType(row.type))) &&
        row.ttl === ttl &&
        isDeepStrictEqual(seenValuesOf(domainName, row), values),
    ),
  );
  if (!isAsSeen) return { problem: goneProblem };
  if (rows.some(({ outside }) => outside !== null)) return { problem: outsideProblem };
  return { rows };
}

export const findManagedDomain = (database: Reader, domainId: string) =>
  database
    .select()
    .from(domain)
    .where(and(eq(domain.id, domainId), eq(domain.managed, true)))
    .get();

export const notManagedProblem = 'Fleet does not manage this domain any more';

/** What visitors get now from everything in a domain, except from the records with these IDs. */
export const listOthers = (database: Reader, domainId: string, exceptIds: readonly string[]) =>
  database
    .select()
    .from(dnsRecord)
    .where(eq(dnsRecord.domainId, domainId))
    .all()
    .filter(({ id, outside }) => !exceptIds.includes(id) && outside?.state !== 'deleted')
    .map((row) => (row.outside?.state === 'changed' ? { ...row, ...row.outside } : row));

/** Decides which records change when a name is pointed at a machine. Changes nothing. The problem is for the owner. */
export function planPointing(
  database: Reader,
  { domainId, seen, name, machineId, runsOnMachineId, reach, addresses }: Pointing,
): { ok: true; plan: PointingPlan } | { ok: false; problem: string } {
  const target = findManagedDomain(database, domainId);
  if (!target) return { ok: false, problem: notManagedProblem };
  const found = findSeenRows(database, target, seen);
  if ('problem' in found) return { ok: false, problem: found.problem };
  const { rows } = found;
  if (rows.some((row) => row.purpose === machineNamePurpose)) {
    return { ok: false, problem: 'Fleet keeps the names of machines itself. They follow the machine' };
  }
  if (rows.some((row) => !isAddressType(row.type) || row.name !== name)) return { ok: false, problem: goneProblem };
  const whole = wholeName(target.name, { type: '', name, content: '' });
  if (whole.length > longestWholeName) return { ok: false, problem: 'This name is too long' };

  if (runsOnMachineId && !database.select().from(machine).where(eq(machine.id, runsOnMachineId)).get()) {
    return { ok: false, problem: 'The machine that the service runs on is not in Fleet any more' };
  }

  const known = readAddresses(database).filter(
    ({ address }) =>
      address.machineId === machineId &&
      address.status === 'active' &&
      address.scope === (reach === 'tailnet' ? 'tailnet' : 'public'),
  );
  const find = (family: AddressFamily, choice: AddressChoice) =>
    known.find(
      ({ address }) => address.family === family && (choice === 'primary' ? address.isPrimary : address.id === choice),
    )?.address;

  const groupId = rows.find((row) => row.groupId)?.groupId ?? randomUUID();
  const others = listOthers(
    database,
    domainId,
    rows.map(({ id }) => id),
  );
  const ofName = others.filter((other) => other.name === name && isAddressType(other.type));
  const [occupied] = ofName;
  if (occupied) {
    const advice =
      occupied.owner === 'external'
        ? findTakeOverProblem([...rows, ...ofName]) === null
          ? 'Choose "Manage in Fleet" for it, and edit it then'
          : 'Delete the records that should not be there on the page Domains first'
        : occupied.purpose === machineNamePurpose
          ? 'It is the name of a machine, so choose another one'
          : rows.length > 0
            ? 'Delete that entry first'
            : 'Edit it';
    return { ok: false, problem: `${whole} points at ${occupied.content} already. ${advice}` };
  }

  const changes: PlannedChange[] = [];
  const targets: PointingPlan['targets'] = [];
  for (const family of families) {
    const type = recordTypeOfFamily[family];
    const row = rows.find((candidate) => candidate.type === type);
    const before = row ? savedRecordOf(row) : null;
    const choice = addresses[family];
    if (choice === null) {
      if (row) changes.push({ domainId, recordId: row.id, seen: before, saved: before, after: null });
      continue;
    }
    const address = find(family, choice);
    if (!address) return { ok: false, problem: 'The machine does not have this address any more. Choose again' };
    const after: SavedRecord = {
      type,
      name,
      content: address.address,
      ttl: before?.ttl ?? recordTtlSeconds,
      prio: null,
      link: {
        machineId,
        addressMode: choice === 'primary' ? 'primary' : 'specific',
        machineAddressId: choice === 'primary' ? null : choice,
        reach,
        runsOnMachineId: runsOnMachineId === machineId ? null : runsOnMachineId,
        groupId,
        purpose: null,
      },
    };
    const conflict = findConflict(target.name, after, others);
    if (conflict) return { ok: false, problem: conflict };
    targets.push({ family, address: address.address });
    changes.push({ domainId, recordId: row?.id ?? randomUUID(), seen: before, saved: before, after });
  }
  const changesNothing = changes.every(({ saved, after }) => isDeepStrictEqual(saved, after));
  const current = rows.map((row) => ({
    family: row.type === 'AAAA' ? ('ipv6' as const) : ('ipv4' as const),
    address: row.content,
  }));
  return { ok: true, plan: { name: whole, changes, changesNothing, targets, current } };
}
