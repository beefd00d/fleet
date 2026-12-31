import type { AuditReader } from '../auditReader';

/** Keeps the sections of the system details, and removes the versions that are too old. A stand-in until that is built. */
export const systemDetailsReader: AuditReader = { read: () => undefined };
