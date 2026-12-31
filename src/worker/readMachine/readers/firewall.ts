import type { AuditReader } from '../auditReader';

/** Fills `firewall_state`. A stand-in until that is built. */
export const firewallReader: AuditReader = { read: () => undefined };
