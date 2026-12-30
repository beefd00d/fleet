import { z } from 'zod';
import {
  calendarDateSchema,
  idSchema,
  locationCodeSchema,
  machineIdentifierSchema,
  machineNameSchema,
  roleCodeSchema,
} from './formats';
import { machineKindSchema, trafficCountingMethodSchema } from './values';

/** What a change answers. A problem is a sentence for the owner. A thrown error reaches only the log. */
export type ChangeResult<Value = unknown> = ({ ok: true } & Value) | { ok: false; problem: string };

/** The role of the one machine that Fleet runs on. No other machine may have it. */
export const centralRoleCode = 'mgt';

/** Kinds that the owner can add before Fleet has connected to the machine. The others come with their own guides. */
export const kindsToAdd = ['vps', 'dedicated', 'proxmox_node'] as const;
export const kindToAddSchema = z.enum(kindsToAdd);

/** A machine inside another one keeps its kind, because its parent and hosting depend on it. */
export const kindsWithParent: readonly string[] = ['vm', 'lxc'];

/** Only these can have other machines inside. */
export const kindsWithChildren: readonly string[] = ['proxmox_node', 'truenas'];

const longestLine = 200;
const longestText = 20_000;
const longestTag = 40;
const mostTags = 20;
const largestPriceCents = 100_000_000;
const longestTermMonths = 120;
const lastDayOfMonth = 31;

const optionalText = (length: number) =>
  z
    .string()
    .trim()
    .max(length, `Use at most ${length} characters`)
    .nullable()
    .transform((text) => text || null);

const wholeNumber = (smallest: number, largest: number, message: string) =>
  z.number(message).int(message).min(smallest, message).max(largest, message).nullable();
const positiveNumberText = 'Enter a number above 0';
const positiveNumber = z.number(positiveNumberText).positive(positiveNumberText).nullable();

/** The fields that the owner enters. Detected ones are not here, because they are read-only. */
const machineDetailFields = z.strictObject({
  kind: machineKindSchema,
  purpose: optionalText(longestLine),
  additionalRoleCodes: z.array(roleCodeSchema),
  tags: z
    .array(z.string().trim().min(1).max(longestTag, `A tag has at most ${longestTag} characters`))
    .max(mostTags, `Use at most ${mostTags} tags`),
  alwaysOn: z.boolean(),
  acceptsNewServices: z.boolean(),
  placementNotes: optionalText(longestText),
  notes: optionalText(longestText),
  providerName: optionalText(longestLine),
  productName: optionalText(longestLine),
  providerLabel: optionalText(longestLine),
  // Shown as a link, so it must never be another kind of address, such as `javascript:`.
  consoleUrl: z.url({ protocol: /^https?$/, error: 'Use an address that starts with https://' }).nullable(),
  priceCents: wholeNumber(0, largestPriceCents, 'Enter a price from $0 to $1,000,000'),
  termMonths: wholeNumber(1, longestTermMonths, `Enter whole months, from 1 to ${longestTermMonths}`),
  renewalDate: calendarDateSchema.nullable(),
  networkGbps: positiveNumber,
  trafficUnmetered: z.boolean(),
  trafficAllowanceTb: positiveNumber,
  trafficResetDay: wholeNumber(1, lastDayOfMonth, `Enter a day from 1 to ${lastDayOfMonth}`),
  trafficCounting: trafficCountingMethodSchema,
});

export const machineDetailsSchema = machineDetailFields.refine(
  ({ trafficUnmetered, trafficAllowanceTb }) => !trafficUnmetered || trafficAllowanceTb === null,
  {
    path: ['trafficAllowanceTb'],
    message: 'Unmetered traffic has no allowance',
  },
);
export type MachineDetails = z.infer<typeof machineDetailsSchema>;

/** Says which version of the machine the owner saw, so that a confirmed change is the one that happens. */
const seenVersion = { machineId: idSchema, seenUpdatedAt: z.number().int() };

/** Only the fields that change. The page saves one at a time. */
export const updateMachineSchema = z.strictObject({ ...seenVersion, changes: machineDetailFields.partial() });

export type MachineUpdate = z.infer<typeof updateMachineSchema>;

export const assignMachineSchema = z.strictObject({
  ...seenVersion,
  primaryRoleId: idSchema,
  locationId: idSchema,
  // Null keeps the identifier that the machine has.
  newIdentifier: machineIdentifierSchema.nullable(),
});
export type MachineAssignment = z.infer<typeof assignMachineSchema>;

export const addressSchema = z.union([z.ipv4(), z.ipv6()], { error: 'Enter an IPv4 or IPv6 address' });

const longestAddressLabel = 60;
const addressLabelSchema = optionalText(longestAddressLabel);

export const addMachineSchema = z.strictObject({
  // Null when the machine is not ordered yet.
  address: addressSchema.nullable(),
  kind: kindToAddSchema,
  primaryRoleId: idSchema,
  locationId: idSchema,
  name: machineNameSchema,
  identifier: machineIdentifierSchema,
});
export type NewMachine = z.infer<typeof addMachineSchema>;

export const machineIdSchema = z.strictObject({ machineId: idSchema });
export const addAddressSchema = z.strictObject({
  machineId: idSchema,
  address: addressSchema,
  label: addressLabelSchema,
});
export const checkAddressSchema = z.strictObject({ address: addressSchema });
export const labelAddressSchema = z.strictObject({ addressId: idSchema, label: addressLabelSchema });
export const addressIdSchema = z.strictObject({ addressId: idSchema });

export const registerCentralMachineSchema = z.strictObject({
  name: machineNameSchema,
  kind: z.enum(['vps', 'dedicated']),
  locationId: idSchema,
  identifier: machineIdentifierSchema,
});
export type CentralMachine = z.infer<typeof registerCentralMachineSchema>;

const digitsInSequence = 2;

interface IdentifierParts {
  roleCode: string;
  sequence: number;
  locationCode: string;
}

export const buildIdentifier = ({ roleCode, sequence, locationCode }: IdentifierParts) =>
  `${roleCode}${String(sequence).padStart(digitsInSequence, '0')}.${locationCode}`;

/** The parts of an identifier such as `app01.nyc`. */
export function splitIdentifier(identifier: string) {
  return {
    roleCode: roleCodeSchema.parse(identifier.slice(0, 3)),
    sequence: Number(identifier.slice(3, 5)),
    locationCode: locationCodeSchema.parse(identifier.slice(6)),
  };
}
