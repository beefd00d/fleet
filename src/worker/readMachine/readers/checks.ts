import type { AuditReader } from '../auditReader';

/** Compares the machine with its expected state. A stand-in until that is built. */
export const checksReader: AuditReader = { read: () => undefined };
