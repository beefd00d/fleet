import type { AuditReader } from '../auditReader';

/** Fills `update_state`. A stand-in until that is built. */
export const updatesReader: AuditReader = { read: () => undefined };
