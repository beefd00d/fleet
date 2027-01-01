import { z } from 'zod';
import { calendarDateSchema, idSchema, machineIdentifierSchema, machineNameSchema } from './formats';
import { hostingKindLabels } from './labels';
import type { DetailField } from './machineChanges';
import { addressSchema, isTrueNas, machineDetailFields } from './machines';
import { hostingKindSchema, machineKindSchema, type HostingKind, type MachineKind } from './values';

// What is asked, shown and accepted for each kind of machine and each place. The browser and the server both ask this file.

export interface KindAndPlace {
  kind: MachineKind;
  hosting: HostingKind;
}

/**
 * The answers to "What is it?", in this order. What runs inside a Proxmox node is no machine but a `guest`, which nobody
 * enters. "Other" can be saved and is shown, and no screen offers it.
 */
export const kindsToAdd = ['vps', 'dedicated', 'sftp', 'network_device'] as const;
export type KindToAdd = (typeof kindsToAdd)[number];

const centralKinds: readonly MachineKind[] = ['vps', 'dedicated'];

/** Everything else is a login or a device, on which Fleet never changes anything. */
export const isServer = (kind: MachineKind) => kind !== 'sftp' && kind !== 'network_device';

/** SFTP storage always has this main role, which makes its identifier. The code must therefore not be changed. */
export const storageRoleCode = 'sto';

/** The only roles whose machines may answer the internet on the web ports: `firewall_is_web` in `bootstrap/`. Never at home. */
export const publicWebRoles: readonly string[] = ['app', 'prx'];

/** Why Fleet never sets up what this machine is, or null. */
export function findSetupExclusion(kind: MachineKind, mainRoleCode: string | null): string | null {
  if (kind === 'network_device') return 'Fleet never sets up a network device and never changes anything on it';
  if (kind === 'sftp') return 'SFTP storage is only a login, so there is nothing for Fleet to set up';
  if (isTrueNas(mainRoleCode)) return 'Fleet sets up a TrueNAS system only with a temporary key, on its tab TrueNAS';
  return null;
}

/** Why such a machine never gets names in public DNS, or null. */
export function findNamesExclusion({ kind, hosting }: KindAndPlace): string | null {
  if (kind === 'network_device') return 'A network device gets no names in DNS';
  if (kind === 'sftp') return 'SFTP storage gets no names in DNS';
  return hosting === 'home' ? 'Machines at home get no names in public DNS. Use the Tailscale name' : null;
}

/** Why a machine at this place cannot be of this kind, or null. */
export function findKindProblem({ kind, hosting, isCentral = false }: KindAndPlace & { isCentral?: boolean }) {
  if (isCentral && !centralKinds.includes(kind)) {
    return 'Fleet runs on this machine, so it is a VPS or a dedicated server';
  }
  return kind === 'vps' && hosting === 'home' ? 'A VPS is always rented, so it cannot be at home' : null;
}

export const listKinds = (place: { hosting: HostingKind; isCentral?: boolean }) =>
  kindsToAdd.filter((kind) => findKindProblem({ ...place, kind }) === null);

/** What a machine can be once the owner says that it is at another place. A server stays a server, and a device a device. */
export const listKindsAt = (hosting: HostingKind, kind: MachineKind): MachineKind[] =>
  isServer(kind) ? listKinds({ hosting }).filter(isServer) : [kind];

const serverFields: readonly DetailField[] = [
  'additionalRoleCodes',
  'acceptsNewServices',
  'placementNotes',
  'consoleUrl',
  'networkGbps',
  'trafficUnmetered',
  'trafficAllowanceTb',
  'trafficResetDay',
  'trafficCounting',
  'isHomeGateway',
];

/** Whether a field that the owner enters means anything for such a machine. The others are hidden and refused. */
export function hasField(field: DetailField, { kind, hosting }: KindAndPlace): boolean {
  if (field === 'isHomeGateway' && hosting !== 'home') return false;
  if (field === 'alwaysOn') return kind !== 'sftp';
  return isServer(kind) || !serverFields.includes(field);
}

/** Whether somebody is paid for it. Without that, a missing provider or price is nothing to find out. */
export const isRented = ({ kind, hosting }: KindAndPlace) => hosting === 'provider' && kind !== 'network_device';

export const describeHosting = (machine: KindAndPlace) =>
  machine.hosting === 'home' || isRented(machine) ? hostingKindLabels[machine.hosting] : 'Not at home';

/** Fleet logs in to a rented server over the internet the first time. */
export const needsPublicAddress = ({ kind, hosting }: KindAndPlace) => isServer(kind) && hosting === 'provider';

const everyNewMachine = {
  hosting: hostingKindSchema,
  locationId: idSchema,
  name: machineNameSchema,
  // The owner confirmed that this is the machine for which the name is on the list of reserved names.
  usesReservedName: z.boolean().optional(),
};
const { notes, productName, providerName, priceCents, termMonths } = machineDetailFields.shape;

const newServerSchema = z.strictObject({
  ...everyNewMachine,
  kind: z.enum(['vps', 'dedicated']),
  // Null for one that is not ordered yet, and for one at home that has none to enter.
  address: addressSchema.nullable(),
  alwaysOn: z.boolean(),
  primaryRoleId: idSchema,
  identifier: machineIdentifierSchema,
  // Asked for together with the location, where a lookup can suggest it.
  providerName: providerName.optional(),
});

const newStorageSchema = z.strictObject({
  ...everyNewMachine,
  kind: z.literal('sftp'),
  identifier: machineIdentifierSchema,
  providerName,
  priceCents,
  termMonths,
  renewalDate: calendarDateSchema.nullable(),
  notes,
});

const newNetworkDeviceSchema = z.strictObject({
  ...everyNewMachine,
  kind: z.literal('network_device'),
  address: addressSchema,
  productName,
  notes,
});

export const addMachineSchema = z
  .discriminatedUnion('kind', [newServerSchema, newStorageSchema, newNetworkDeviceSchema])
  .superRefine((machine, context) => {
    const message = findKindProblem(machine);
    if (message) context.addIssue({ code: 'custom', path: ['kind'], message });
  });
export type NewMachine = z.infer<typeof addMachineSchema>;
export type NewServer = z.infer<typeof newServerSchema>;

/** One that does not exist yet. At home there is nothing to order from a provider. */
export const isOrder = (machine: NewMachine) => needsPublicAddress(machine) && 'address' in machine && !machine.address;

/** Corrects "Is it rented or at home?". What else has to change with it is in the same request. */
export const changeHostingSchema = z.strictObject({
  machineId: idSchema,
  seenUpdatedAt: z.number().int(),
  hosting: hostingKindSchema,
  kind: machineKindSchema,
  locationId: idSchema,
  // Null keeps the identifier that the machine has.
  newIdentifier: machineIdentifierSchema.nullable(),
});
export type HostingChange = z.infer<typeof changeHostingSchema>;

/** The machine is null for one that does not exist yet. */
export const findSameAddressSchema = z.strictObject({ address: addressSchema, machineId: idSchema.nullable() });

export const checkAddressSchema = z.strictObject({
  address: addressSchema,
  kind: z.enum(kindsToAdd),
  hosting: hostingKindSchema,
});
