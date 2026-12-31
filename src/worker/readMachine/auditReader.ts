import type { Transaction } from '../../server/database/connection';
import type { machine } from '../../server/database/schema';
import type { Audit } from '../../shared';

type Machine = typeof machine.$inferSelect;

export interface AuditOfMachine {
  machine: Machine;
  audit: Audit;
  /** When the machine answered. */
  seenAt: Date;
}

export interface FailedAudit {
  machine: Machine;
  /** Why there is no answer, as one sentence for the owner. */
  problem: string;
  failedAt: Date;
}

/**
 * What one part of Fleet takes from each audit. Both run in the transaction that saves the audit, so they must not wait for anything. A
 * reader that throws undoes only its own changes.
 */
export interface AuditReader {
  read: (transaction: Transaction, audit: AuditOfMachine) => void;
  /** After a failed login too, so that a check becomes `unknown` and never stays `ok`. */
  fail?: (transaction: Transaction, audit: FailedAudit) => void;
}
