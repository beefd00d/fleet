import { z } from 'zod';
import { checkKeySchema, seenMarkSchema } from './checks';
import { idSchema } from './formats';
import { addressFamilySchema } from './values';

// Changes of a machine that the owner starts with **Fix it** or on the tab Firewall. See "Fixes" in `docs/architecture.md`.

const largestPort = 65_535;
const longestText = 1000;
const mostRules = 50;
/** From the answer of a machine. The tool on the machine compares it with what is there, and never gives it to a shell. */
const machineText = z.string().max(longestText);

const isPort = (text: string) => /^[1-9]\d{0,4}$/.test(text) && Number(text) <= largestPort;
const portsSchema = z.string().refine((text) => {
  const [first = '', last, ...rest] = text.split(':');
  return isPort(first) && rest.length === 0 && (last === undefined || (isPort(last) && Number(first) < Number(last)));
}, 'Enter a port such as 8080, or a range such as 8000:8010');

/** What the owner enters for a rule. UFW makes one rule for each address family of it, with the comment `fleet owner`. */
export const ownerRuleSchema = z
  .strictObject({
    action: z.enum(['allow', 'deny']),
    protocol: z.enum(['any', 'tcp', 'udp']),
    /** Null for every port. */
    port: portsSchema.nullable(),
    /** Null for everybody. */
    source: z
      .union([z.ipv4(), z.ipv6(), z.cidrv4(), z.cidrv6()], 'Enter an address such as 203.0.113.7, or a network')
      .refine((source) => !/\/0+$/.test(source), 'Leave this empty for everybody')
      .nullable(),
  })
  .refine(({ port, protocol }) => !port?.includes(':') || protocol !== 'any', {
    path: ['protocol'],
    message: 'A range of ports needs TCP or UDP',
  })
  .refine(({ port, source }) => port !== null || source !== null, {
    path: ['port'],
    message: 'Enter a port, an address or both',
  });
export type OwnerRule = z.infer<typeof ownerRuleSchema>;

/** One rule of UFW, as `fleet-audit` gives it. */
export const ufwRuleSchema = z.object({
  family: addressFamilySchema,
  action: machineText,
  direction: machineText,
  protocol: machineText,
  to_address: machineText,
  to_port: machineText,
  to_application: machineText.nullable(),
  from_address: machineText,
  from_port: machineText,
  from_application: machineText.nullable(),
  interface_in: machineText.nullable(),
  interface_out: machineText.nullable(),
  log: machineText.nullable(),
  comment: machineText,
});
export type UfwRule = z.infer<typeof ufwRuleSchema>;

/** What the role `remove_access` takes away. It deletes nothing. */
export const accessToRemoveSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('user'), name: machineText }),
  z.strictObject({
    kind: z.literal('key'),
    /** Null for a file that counts for every user. */
    user: machineText.nullable(),
    path: machineText,
    fingerprints: z.array(machineText).min(1),
  }),
  z.strictObject({
    kind: z.literal('container'),
    name: machineText,
    protocol: machineText,
    port: z.number().int(),
  }),
  z.strictObject({ kind: z.literal('ssh_server'), port: z.number().int(), units: z.array(machineText) }),
]);
export type AccessToRemove = z.infer<typeof accessToRemoveSchema>;

/** Tags of `machine.yml` that a fix runs again. */
export const fixTags = [
  'hostname',
  'time_sync',
  'sshd',
  'tailscale',
  'firewall',
  'docker',
  'audit',
  'automatic_updates',
] as const;
export type FixTag = (typeof fixTags)[number];

export const machineChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('role'), tag: z.enum(fixTags) }),
  z.strictObject({
    type: z.literal('firewall_rules'),
    add: z.array(ownerRuleSchema).max(mostRules),
    remove: z.array(ufwRuleSchema).max(mostRules),
  }),
  z.strictObject({ type: z.literal('remove_access'), access: accessToRemoveSchema }),
]);
export type MachineChange = z.infer<typeof machineChangeSchema>;

/** What a change would do, as the machine said it. */
export const changePreviewSchema = z.object({
  /** Empty when there is nothing that Fleet can put right. */
  changes: z.array(z.string()),
  notes: z.array(z.string()),
  /** Stands for all of it. The change stops when the machine gives another one by then. */
  hash: z.string(),
});
export type ChangePreview = z.infer<typeof changePreviewSchema>;

export const fixFindingSchema = z.strictObject({
  machineId: idSchema,
  checkKey: checkKeySchema,
  /** `mark` of the finding that the owner saw. */
  mark: seenMarkSchema,
});
export type FixFinding = z.infer<typeof fixFindingSchema>;

export const namesFixSchema = fixFindingSchema.omit({ checkKey: true });
export type NamesFix = z.infer<typeof namesFixSchema>;

/** Which finding a job puts right. */
export const fixedFindingSchema = fixFindingSchema.omit({ machineId: true });

export const changeFirewallSchema = z.strictObject({
  machineId: idSchema,
  add: ownerRuleSchema.nullable(),
  /** `mark` of a rule on the tab Firewall. With `add` as well, it is edited. */
  remove: seenMarkSchema.nullable(),
});
export type FirewallChangeRequest = z.infer<typeof changeFirewallSchema>;

/** How **Fix it** goes on. */
export type FixStart =
  /** A job that looks at what the change would do, and changes nothing. */
  | { kind: 'preview'; jobId: string }
  /** Fleet does not do it. Commands are for the machine itself. */
  | { kind: 'by_hand'; reason: string; commands: string[] };

export type ShownPreview =
  { state: 'looking' } | { state: 'failed'; problem: string } | { state: 'ready'; changes: string[]; notes: string[] };
