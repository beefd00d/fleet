import { machineNamePurpose } from './machineNames';
import type { ManagedRecord } from './planRecords';

/** Why Fleet cannot take over A and AAAA records, and what to do. `records` are all of that name. */
export function findTakeOverProblem(records: readonly Pick<ManagedRecord, 'owner' | 'purpose' | 'type'>[]) {
  if (records.some(({ owner, purpose }) => owner === 'fleet' && purpose === machineNamePurpose)) {
    return 'This is the name of a machine, which Fleet manages itself. Delete this record, or visitors get both';
  }
  const types = records.map(({ type }) => type);
  return new Set(types).size < types.length
    ? 'This name has several addresses of the same kind, and Fleet points a name at one machine. Delete the ones that should not be there'
    : null;
}
