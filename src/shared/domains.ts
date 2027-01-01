import { z } from 'zod';
import { idSchema } from './formats';
import type { Move } from './jobs';
import {
  addressFamilySchema,
  reachKindSchema,
  type AddressFamily,
  type AddressScope,
  type DnsChangeResult,
  type DnsRecordOwner,
  type ReachKind,
} from './values';

// The contract of the page Domains. See "Domains and their records" in `docs/architecture.md`.

export interface OutsideValues {
  type: string;
  name: string;
  content: string;
  ttl: number;
  prio: number | null;
}

/** What is at the DNS provider, when somebody changed a record of Fleet there. */
export type OutsideRecord = ({ state: 'changed' } & OutsideValues) | { state: 'deleted' };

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
  /** How many of its records and names need the owner. */
  findingCount: number;
  /** Empty for a domain that is not managed, as is `others`. */
  names: PointedName[];
  others: OtherRecord[];
}

export interface DomainList {
  keys: 'missing' | 'unreadable' | 'set';
  /** When Fleet last asked the provider for the domains, ready to show. Null before the first time. */
  askedAt: string | null;
  /** Why the provider gave no list of domains the last time, or null. */
  problem: string | null;
  domains: DomainRow[];
  /** The newest changes in the domains that are managed. */
  history: DnsSave[];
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

/** What the owner has to know about a record or a name. The page has the words. */
export type RecordFinding = 'unknown_public_address' | 'unknown_private_address' | 'missing_address';
export type NameFinding = 'mixed_reach' | 'several_entries' | 'different_machines' | 'only_ipv6';

export interface ShownRecord {
  id: string;
  type: string;
  /** The whole name, with the domain. */
  name: string;
  content: string;
  ttl: number;
  prio: number | null;
  owner: DnsRecordOwner;
  /** The address of the machine that was chosen for it. Null when it follows the primary one, or no machine. */
  chosenAddressId: string | null;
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
  /** About the address that is at the provider now. */
  finding: RecordFinding | null;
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
  /** The machine that the records follow. Null when they follow none. */
  machineId: string | null;
  /** The machine that the service runs on, when visitors reach it through another one. */
  runsOn: { machineId: string; machineName: string } | null;
  records: ShownRecord[];
  findings: NameFinding[];
  /** The last change of it, when that was a move that can be undone. */
  lastMove: Move | null;
  /** Why **Manage in Fleet** does not work for it, or null. Only for a name that Fleet does not manage. */
  takeOverProblem: string | null;
}

export interface OtherRecord extends ShownRecord {
  /** NS and SOA records are only shown. */
  isReadOnly: boolean;
}

type LookedAt = Pick<ShownRecord, 'outside' | 'newAddress' | 'finding'>;
/** Whether something about a record, or about a name and its records, needs the owner. */
export const needsLook = (entry: LookedAt | Pick<PointedName, 'records' | 'findings'>): boolean =>
  'records' in entry
    ? entry.findings.length > 0 || entry.records.some(needsLook)
    : Boolean(entry.outside ?? entry.newAddress ?? entry.finding);

/** In the history, so that a busy domain does not hide another. Older changes stay in the database. */
export const shownChangesOfDomain = 60;

/** Everything that was changed at once, newest first in a list. */
export interface DnsSave {
  key: string;
  /** Null for changes of Fleet 0.1. */
  saveId: string | null;
  /** The domains that it changed. */
  domainNames: string[];
  reason: string;
  actor: string;
  /** Ready to show. */
  changedAt: string;
  changes: {
    key: string;
    type: string;
    name: string;
    /** When the change gave the record another name. */
    formerName: string | null;
    before: string | null;
    after: string | null;
    /** When the change gave the record another TTL. */
    ttls: { before: number; after: number } | null;
    result: DnsChangeResult;
  }[];
  /** Why **Undo** does not work for it, or null. */
  undoProblem: string | null;
  isForEmail: boolean;
}

export const recordTypeOfFamily = { ipv4: 'A', ipv6: 'AAAA' } as const satisfies Record<AddressFamily, string>;

const emailNames = /(^|\.)(_dmarc|_domainkey|_mta-sts|_smtp\._tls)(\.|$)/i;
const emailTexts = /^"?(v=spf1|v=dmarc1|v=dkim1|v=stsv1|v=tlsrptv1)/i;

/** Whether a mistake in this record can stop email. */
export const isUsedForEmail = ({ type, name, content }: { type: string; name: string; content: string }) =>
  type === 'MX' || emailNames.test(name) || (type === 'TXT' && emailTexts.test(content));

const seenRecordSchema = seenValuesSchema.extend({ recordId: idSchema, ttl: z.number() });
export type SeenRecord = z.infer<typeof seenRecordSchema>;

const label = '[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?';
const longestName = 200;
/** The part before the domain. Empty for the bare domain. The first part can be `*`. */
export const recordNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(longestName)
  .regex(new RegExp(`^((\\*|${label})(\\.${label})*)?$`), 'Use letters, digits, hyphens and dots, such as "photos"');

/** For a form, which shows its own message. */
export const isUsableRecordName = (name: string) => recordNameSchema.safeParse(name).success;

/** `primary` follows the machine. An ID is one address of it. */
const addressChoiceSchema = z.union([z.literal('primary'), idSchema]);
export type AddressChoice = z.infer<typeof addressChoiceSchema>;

export const pointNameSchema = z.strictObject({
  domainId: idSchema,
  /** The records of the name that is edited. Empty for a new one. */
  seen: z.array(seenRecordSchema).max(2),
  name: recordNameSchema,
  /** The machine that visitors reach. */
  machineId: idSchema,
  /** The one that the service runs on, when that is another one. */
  runsOnMachineId: idSchema.nullable(),
  reach: reachKindSchema,
  /** Null for a family that gets no record. */
  addresses: z
    .strictObject({ ipv4: addressChoiceSchema.nullable(), ipv6: addressChoiceSchema.nullable() })
    .refine(({ ipv4, ipv6 }) => ipv4 !== null || ipv6 !== null, 'Choose at least one address'),
});
export type Pointing = z.infer<typeof pointNameSchema>;

export interface PointTarget {
  id: string;
  name: string;
  mainRoleCode: string | null;
  /** Its role opens ports 80 and 443 to the internet. */
  servesPublicSites: boolean;
  /** Only those that a name can point at. */
  addresses: {
    id: string;
    address: string;
    family: AddressFamily;
    reach: ReachKind;
    label: string | null;
    isPrimary: boolean;
  }[];
}

const checkedAddressSchema = z.object({ family: addressFamilySchema, address: z.string() });
/** What a job is told to look at before a name points at a machine. */
export const checkRequestSchema = z.object({
  domainId: idSchema,
  /** The whole name. */
  name: z.string(),
  machineId: idSchema,
  /** The machine behind the one that visitors reach, when the service runs on another one. */
  runsOnMachineId: idSchema.nullish(),
  targets: z.array(checkedAddressSchema),
  /** Where the name points now. */
  current: z.array(checkedAddressSchema),
});
export type CheckRequest = z.infer<typeof checkRequestSchema>;

const checkStates = ['passed', 'warning', 'unchecked'] as const;
export type CheckState = (typeof checkStates)[number];
const familyAnswerSchema = z.boolean().nullable();
/** What was found out about a service before its name points at a machine. */
export const serviceCheckSchema = z.object({
  lines: z.array(
    z.object({
      state: z.enum(checkStates),
      text: z.string(),
      /** About the machine and not the service: a healthy machine does not mean that anything looked at the service. */
      isAboutMachine: z.boolean().optional(),
    }),
  ),
  /** Whether the site works at the new address of each family. Null when that was not checked, or there is none. */
  answers: z.object({ ipv4: familyAnswerSchema, ipv6: familyAnswerSchema }),
});
export type ServiceCheck = z.infer<typeof serviceCheckSchema>;

/** The types that the owner adds by hand. A and AAAA come from pointing a name at a machine. */
export const otherRecordTypes = ['CNAME', 'ALIAS', 'TXT', 'MX', 'SRV', 'CAA'] as const;
const otherRecordTypeSchema = z.enum(otherRecordTypes);
export type OtherRecordType = (typeof otherRecordTypes)[number];
export const isOtherRecordType = (type: string): type is OtherRecordType =>
  otherRecordTypeSchema.safeParse(type).success;

export const otherRecordHints: Readonly<Record<OtherRecordType, { purpose: string; example: string }>> = {
  CNAME: {
    purpose:
      'Makes the name an alias of another name. No other record can have the same name, so the bare domain cannot have one.',
    example: 'shop.example.net',
  },
  ALIAS: {
    purpose:
      'Like a CNAME, but also for the bare domain. Porkbun looks up the other name and answers with its addresses.',
    example: 'shop.example.net',
  },
  TXT: {
    purpose:
      'Text that other services read, such as proof that you own the domain, or who may send email for it (SPF, DKIM, DMARC).',
    example: 'v=spf1 include:mail.example.net -all',
  },
  MX: {
    purpose: 'The server that receives email for the domain. The one with the lowest priority is tried first.',
    example: 'mail.example.net',
  },
  SRV: {
    purpose:
      'The server and port of a service, for programs that look it up. The name starts with the service and the ' +
      'protocol, each with an underscore, such as _sip._tcp. The value is weight, port and server.',
    example: '5 5060 sip.example.net',
  },
  CAA: {
    purpose: 'Who may issue HTTPS certificates for the domain. A wrong value blocks new certificates.',
    example: '0 issue "letsencrypt.org"',
  },
};

/** The types whose records have a priority. */
export const typesWithPriority: readonly string[] = ['MX', 'SRV'];

/** A name, and no IP address: the last part of a name is never a number. */
const hostName = `(?!([^ ]*\\.)?\\d+\\.?$)${label}(\\.${label})*\\.?`;
const hostPattern = new RegExp(`^${hostName}$`, 'i');
const contentPatterns: Readonly<Record<OtherRecordType, RegExp>> = {
  CNAME: hostPattern,
  ALIAS: hostPattern,
  // A single dot says that the domain receives no email.
  MX: new RegExp(`^(\\.|${hostName})$`, 'i'),
  // Everything that can be typed, without line breaks.
  TXT: /^[^\p{Cc}]+$/u,
  SRV: new RegExp(`^\\d{1,5} \\d{1,5} (\\.|${hostName})$`, 'i'),
  CAA: /^\d{1,3} (issue|issuewild|iodef) "[^"\p{Cc}]*"$/u,
};
const longestContent = 2048;

/** The highest value of each number that the content begins with. */
const highestNumbers: Readonly<Partial<Record<OtherRecordType, readonly number[]>>> = {
  SRV: [65_535, 65_535],
  CAA: [255],
};

export const isRecordContent = (type: OtherRecordType, content: string) => {
  const parts = content.split(' ');
  return (
    content.length <= longestContent &&
    contentPatterns[type].test(content) &&
    (highestNumbers[type] ?? []).every((highest, index) => Number(parts[index]) <= highest)
  );
};

const serviceName = /^_[a-z0-9-]+\._[a-z0-9-]+(\.|$)/i;
/** Programs look for an SRV record only under a name with the service and the protocol. */
export const isNameForType = (type: OtherRecordType, name: string) => type !== 'SRV' || serviceName.test(name);
export const serviceNameHint = 'Start with the service and the protocol, such as _sip._tcp';

export const shortestTtlSeconds = 600;
const longestTtlSeconds = 86_400;
const highestPriority = 65_535;

export const saveOtherRecordSchema = z
  .strictObject({
    domainId: idSchema,
    /** Null for a new record. */
    seen: seenRecordSchema.nullable(),
    type: otherRecordTypeSchema,
    name: recordNameSchema,
    content: z.string().trim(),
    prio: z.int().min(0).max(highestPriority).nullable(),
    ttl: z.int().min(shortestTtlSeconds).max(longestTtlSeconds),
    isEmailConfirmed: z.boolean(),
  })
  .refine(({ type, content }) => isRecordContent(type, content), 'This value is not valid for this record type')
  .refine(({ type, name }) => isNameForType(type, name), serviceNameHint)
  .refine(
    ({ type, prio }) => typesWithPriority.includes(type) === (prio !== null),
    'Only MX and SRV records have a priority',
  );
export type OtherRecordInput = z.infer<typeof saveOtherRecordSchema>;

export const deleteRecordsSchema = z.strictObject({
  records: z.array(seenRecordSchema).min(1).max(mostRecordsAtOnce),
  isEmailConfirmed: z.boolean(),
});
export type RecordsToDelete = z.infer<typeof deleteRecordsSchema>;

export const undoSaveSchema = z.strictObject({ saveId: idSchema, isEmailConfirmed: z.boolean() });
export type UndoRequest = z.infer<typeof undoSaveSchema>;

/** A record that still has an earlier address of its machine. */
export interface OutdatedRecord {
  recordId: string;
  type: string;
  name: string;
  domainName: string;
  machineId: string;
  machineName: string;
  content: string;
  newAddress: string;
}

const mostAddressUpdates = 500;
export const updateAddressesSchema = z.strictObject({
  records: z
    .array(z.strictObject({ recordId: idSchema, newAddress: z.string() }))
    .min(1)
    .max(mostAddressUpdates),
});
export type AddressUpdates = z.infer<typeof updateAddressesSchema>;
