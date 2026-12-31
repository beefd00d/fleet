import { z } from 'zod';
import { idSchema } from './formats';
import type { AddressFamily, AddressScope, DnsRecordOwner, ReachKind } from './values';

// The contract of the Domains pages. See "Domains and DNS records" in `docs/architecture.md`.

export interface OutsideValues {
  type: string;
  name: string;
  content: string;
  ttl: number;
  prio: number | null;
}

/** What is at the DNS provider, when somebody changed a record of Fleet there. */
export type OutsideRecord = ({ state: 'changed' } & OutsideValues) | { state: 'deleted' };

export const domainNameSchema = z.strictObject({ name: z.hostname().toLowerCase() });

export const setManagedSchema = z.strictObject({ domainId: idSchema, managed: z.boolean() });
export type ManagedChange = z.infer<typeof setManagedSchema>;

const mostRecordsAtOnce = 20;
export const recordIdsSchema = z.strictObject({ recordIds: z.array(idSchema).min(1).max(mostRecordsAtOnce) });

/** A record as the page showed it, with the whole name. A change is refused when it is something else by now. */
export const seenValuesSchema = z.strictObject({
  type: z.string(),
  name: z.string(),
  content: z.string(),
  prio: z.number().nullable(),
});
export type SeenValues = z.infer<typeof seenValuesSchema>;

export const settleOutsideChangeSchema = z.strictObject({
  recordId: idSchema,
  /** `keep` takes over what is at the provider. `restore` puts the value of Fleet back. */
  choice: z.enum(['keep', 'restore']),
  /** What the owner saw at the provider. Null when the record was deleted. */
  seen: seenValuesSchema.nullable(),
  /** The owner confirmed that a mistake stops email. */
  isEmailConfirmed: z.boolean(),
});
export type OutsideChoice = z.infer<typeof settleOutsideChangeSchema>;

export interface DomainRow {
  id: string;
  name: string;
  isBase: boolean;
  managed: boolean;
  /** Null when nobody has looked, which is so for a domain that is not managed. */
  areNameserversOk: boolean | null;
  /** Ready to show. Null when its records were never read. */
  readAt: string | null;
  /** Why its records could not be read or changed the last time, or null. */
  problem: string | null;
  /** Null for a domain that is not managed. */
  recordCount: number | null;
  /** How many things on its page need the owner. */
  findingCount: number;
}

export interface DomainList {
  keys: 'missing' | 'unreadable' | 'set';
  /** When Fleet last asked the provider for the domains, ready to show. Null before the first time. */
  askedAt: string | null;
  /** Why the provider gave no list of domains the last time, or null. */
  problem: string | null;
  domains: DomainRow[];
}

/** A machine that has the address of a record. */
export interface AddressOwner {
  machineId: string;
  machineName: string;
  scope: AddressScope;
  label: string | null;
  isPrimary: boolean;
  /** The address was not found on the machine lately. */
  isMissing: boolean;
  reverseNames: string[] | null;
  reverseLookedUpAt: string | null;
}

export interface ShownRecord {
  id: string;
  type: string;
  /** The whole name, with the domain. */
  name: string;
  content: string;
  ttl: number;
  prio: number | null;
  owner: DnsRecordOwner;
  /** Null when the record is at the provider as Fleet saved it. */
  outside: ({ state: 'changed' } & SeenValues) | { state: 'deleted' } | null;
  /** For A and AAAA: who has the address. More than one only for private addresses. */
  owners: AddressOwner[];
  /** The address that the machine has now, when the record still has an earlier one. */
  newAddress: string | null;
  /** The virtual machine or container of a Proxmox node that has the address, when no machine has it. */
  guest: string | null;
  /** Kept by Fleet for a machine, from its name and identifier. Not changed here. */
  isMachineName: boolean;
  /** What the owner has to know about it, as whole sentences without a period. */
  warnings: string[];
  isForEmail: boolean;
}

/** The A and AAAA records of one name. */
export interface PointedName {
  key: string;
  name: string;
  owner: DnsRecordOwner;
  /** Kept by Fleet for a machine, from its name and identifier. Not changed here. */
  isMachineName: boolean;
  reach: ReachKind | null;
  /** The machine that the service runs on, when visitors reach it through another one. */
  runsOn: { machineId: string; machineName: string } | null;
  records: ShownRecord[];
  warnings: string[];
  /** Why **Manage in Fleet** does not work for it, or null. Only for a name that Fleet does not manage. */
  takeOverProblem: string | null;
}

export interface OtherRecord extends ShownRecord {
  /** NS and SOA records are only shown. */
  isReadOnly: boolean;
}

/** What the page of one domain shows. */
export interface DomainPage extends DomainRow {
  /** Whether the keys are there, without which nothing can be changed. */
  hasKeys: boolean;
  /** Why the last reading of all domains gave nothing, or null. */
  readingProblem: string | null;
  names: PointedName[];
  others: OtherRecord[];
}

export const recordTypeOfFamily = { ipv4: 'A', ipv6: 'AAAA' } as const satisfies Record<AddressFamily, string>;

const emailNames = /(^|\.)(_dmarc|_domainkey|_mta-sts|_smtp\._tls)(\.|$)/i;
const emailTexts = /^"?(v=spf1|v=dmarc1|v=dkim1|v=stsv1|v=tlsrptv1)/i;

/** Whether a mistake in this record can stop email. */
export const isUsedForEmail = ({ type, name, content }: { type: string; name: string; content: string }) =>
  type === 'MX' || emailNames.test(name) || (type === 'TXT' && emailTexts.test(content));
