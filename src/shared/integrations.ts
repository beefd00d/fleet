import { z } from 'zod';
import { formChangeSchema } from './formChange';
import { fallbackDatabaseSchema } from './values';

const longestKey = 200;
const keySchema = (start: string) =>
  z
    .string()
    .trim()
    .max(longestKey)
    .regex(new RegExp(`^${start}_[A-Za-z0-9_]+$`), `Starts with ${start}_ and has only letters, digits and _`);

/** Both parts of an API key of Porkbun, as its website shows them. */
export const porkbunKeysSchema = z.strictObject({ apiKey: keySchema('pk1'), secretKey: keySchema('sk1') });
export type PorkbunKeys = z.infer<typeof porkbunKeysSchema>;

/** What the last test found out while Porkbun could be reached. */
export const porkbunCheckSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** The address from which Porkbun sees Fleet. Null when it refused the keys. */
  seenFrom: z.string().nullable(),
  /** Sentences for the owner. Empty when Fleet can create the names of machines. */
  problems: z.array(z.string()),
});
export type PorkbunCheck = z.infer<typeof porkbunCheckSchema>;

/** The API key of iplocate.io. Its documentation does not say how one looks. */
export const iplocateKeySchema = z.strictObject({
  key: z
    .string()
    .trim()
    .max(longestKey)
    .regex(/^[A-Za-z0-9._-]{8,}$/, 'Has at least 8 letters, digits, ., - and _'),
});
export type IplocateKey = z.infer<typeof iplocateKeySchema>;

/** The account ID and a licence key of MaxMind, which its downloads ask for. */
export const maxmindKeysSchema = z.strictObject({
  accountId: z
    .string()
    .trim()
    .regex(/^\d{1,12}$/, 'Has only digits'),
  licenseKey: z
    .string()
    .trim()
    .max(longestKey)
    .regex(/^[A-Za-z0-9_]{16,}$/, 'Has at least 16 letters, digits and _'),
});
export type MaxmindKeys = z.infer<typeof maxmindKeysSchema>;

export const chooseFallbackDatabaseSchema = formChangeSchema(fallbackDatabaseSchema);

/** How the last test of iplocate.io or MaxMind went, or the last work with it. */
export const lookupCheckSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** Sentences for the owner. Empty while the service answers. */
  problems: z.array(z.string()),
});
export type LookupCheck = z.infer<typeof lookupCheckSchema>;

/** `unreadable` are keys that Fleet's secret key does not open. The keys themselves never leave the server. */
export type SavedKeysState = 'missing' | 'unreadable' | 'set';

/** The tag of every server that Fleet sets up. The Tailscale policy decides by it who may reach the machine. */
export const serverTag = 'tag:server';
/** The tag of the machine that Fleet runs on. */
export const centralTag = 'tag:fleet';
/** For the owner to add to `ssh` in the policy file. With `check` in place of `accept`, Tailscale would wait for a browser. */
export const tailscaleSshRule = `{
  "action": "accept",
  "src":    ["${centralTag}"],
  "dst":    ["${serverTag}"],
  "users":  ["root"],
},`;

/** An OAuth client of Tailscale, which can make keys for new machines. The form allows only what its website shows. */
export const tailscaleClientSchema = z.strictObject({
  clientId: z
    .string()
    .trim()
    .max(longestKey)
    .regex(/^(?!tskey-)[A-Za-z0-9]+$/, 'Has only letters and digits'),
  clientSecret: z
    .string()
    .trim()
    .max(longestKey)
    .regex(/^tskey-client-[A-Za-z0-9-]+$/, 'Starts with tskey-client- and has only letters, digits and -'),
});
export type TailscaleClient = z.infer<typeof tailscaleClientSchema>;

export const tailscaleCheckSchema = z.object({
  /** Tells whether the ID and secret are still the ones that were tested. Neither can be read from it. */
  client: z.string(),
  checkedAt: z.iso.datetime(),
  /** Sentences for the owner. Empty when new machines can join the tailnet. */
  problems: z.array(z.string()),
  /** What is not needed yet. */
  notes: z.array(z.string()),
});
export type TailscaleCheck = z.infer<typeof tailscaleCheckSchema>;

const serviceAddressSchema = z
  .url({ protocol: /^https?$/, error: 'Enter an address such as https://harbor.example.ts.net:8444' })
  .max(longestKey)
  .refine((address) => {
    const { pathname, search, hash, username } = new URL(address);
    return pathname === '/' && !search && !hash && !username;
  }, 'Enter only the start of the address, without what comes after the name and the port')
  .transform((address) => new URL(address).origin);
const pulseTokenSchema = z
  .string()
  .trim()
  .max(longestKey)
  .regex(/^[A-Za-z0-9_-]{32,}$/, 'Has at least 32 letters, digits, - and _');

/** How Fleet reads Pulse and connects machines to it. */
export const pulseAccessSchema = z.strictObject({
  /** Where Fleet itself reaches Pulse. */
  address: serviceAddressSchema,
  /** Where the agents on the machines reach it. */
  agentAddress: serviceAddressSchema,
  /** May only look. */
  readToken: pulseTokenSchema,
  /** Makes the tokens of agents and adds Proxmox nodes. Never used for reading. */
  setupToken: pulseTokenSchema,
});
export type PulseAccess = z.infer<typeof pulseAccessSchema>;

/** One API key of Dokploy and where Fleet reaches Dokploy. Fleet has two: one that may only look, and one for setups. */
export const dokployAccessSchema = z.strictObject({
  address: serviceAddressSchema,
  key: z
    .string()
    .trim()
    .max(longestKey)
    .regex(/^[A-Za-z0-9_-]{16,}$/, 'Has at least 16 letters, digits, - and _'),
});
export type DokployAccess = z.infer<typeof dokployAccessSchema>;

/** What the role `tailnet_services` leaves for Fleet. Nothing in it is secret. */
export const dokployPlaceSchema = z.object({
  /** Where the containers of Fleet reach Dokploy. */
  address: serviceAddressSchema,
  /** Where the owner opens the panel. */
  panelAddress: serviceAddressSchema,
});
export type DokployPlace = z.infer<typeof dokployPlaceSchema>;
