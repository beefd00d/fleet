import { removeOldVersions } from '../../../server/systemDetails/saveSystemDetails';
import type { AuditReader } from '../auditReader';

/** Removes the versions that are too old. The sections themselves are saved with the specs, by `saveDetection`, which a setup uses too. */
export const systemDetailsReader: AuditReader = {
  read: (transaction, { machine, seenAt }) => removeOldVersions(transaction, machine.id, seenAt),
};
