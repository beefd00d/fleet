import { saveResults } from '../../../server/checks/saveResults';
import { readSubject } from '../../../server/checks/subject';
import type { AuditReader } from '../auditReader';

/** Compares the machine with its expected state. Without an answer every check becomes `unknown` and keeps what was open. */
export const checksReader = {
  read: (transaction, { machine, audit, outside, settings, seenAt }) =>
    saveResults(transaction, readSubject(transaction, settings, { machine, audit, outside, now: seenAt })),
  fail: (transaction, { machine, problem, outside, settings, failedAt }) =>
    saveResults(
      transaction,
      readSubject(transaction, settings, { machine, audit: { problem }, outside, now: failedAt }),
    ),
} satisfies AuditReader;
