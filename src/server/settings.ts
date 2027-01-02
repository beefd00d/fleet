import { join } from 'node:path';
import { z } from 'zod';
import { locationCodeSchema, machineNameSchema } from '../shared/formats';
import { correctedTimezoneSchema } from '../shared/timezones';

const defaultWebPort = 8080;
const localAddress = '127.0.0.1';

/** Stands for the router of the container's network, which is where requests to a published port come from. */
export const gatewayKeyword = 'gateway';

// Tailscale reports this instead of a person for a device with a tag.
const taggedDevicesLogin = 'tagged-devices';

const loginSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[^\s,]+$/, 'Must be one login, such as alex@example.dev')
  .refine((login) => login !== taggedDevicesLogin, 'Devices with a tag have no user and can never sign in');

const commaSeparated = <Item extends z.ZodType<string, string>>(item: Item) =>
  z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item).min(1));

/** A list as JSON, because the comment of a key can hold any other sign. */
const publicKeysSchema = z
  .string()
  .transform((text, context): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      context.addIssue({ code: 'custom', message: 'Must be a JSON list of public SSH keys' });
      return z.NEVER;
    }
  })
  .pipe(
    z.array(
      z
        .string()
        .trim()
        .regex(/^[^\r\n]+$/, 'Must be one line for each key'),
    ),
  );

const timezoneFromInstaller = correctedTimezoneSchema.prefault('America/Chicago');

const sharedSettings = {
  // Anything else than the two named modes counts as production, so that a missing value is the strict one.
  NODE_ENV: z.enum(['production', 'development', 'test']).default('production'),
  FLEET_DATA_DIRECTORY: z.string().min(1).default('.data'),
  FLEET_MIGRATIONS_DIRECTORY: z.string().min(1).default('drizzle'),
  /** Folders shared with the updater on the machine: `request` and `status`. Without them there is no updater. */
  FLEET_HOST_DIRECTORY: z.string().min(1).optional(),
  FLEET_RELEASES_ADDRESS: z.url({ protocol: /^https?$/ }).optional(),
  /** Shared by the two containers and nothing else, in memory. Missing with a `compose.yaml` from before it, and then the heartbeat does not check `web`. */
  FLEET_SOCKET_DIRECTORY: z.string().min(1).optional(),
  // The folder with `latest.json` from fleet-audit. The folder, not the file, because each run replaces the file.
  FLEET_AUDIT_DIRECTORY: z.string().min(1).optional(),
  /** Locks the secrets that Fleet keeps in files. Kept outside the data folder, so that no backup has both. */
  FLEET_SECRET_KEY: z
    .string()
    .regex(/^[0-9a-f]{64}$/, 'Must be 64 digits of a hexadecimal number')
    .optional(),
  // The domain that the names of all machines are in.
  FLEET_BASE_DOMAIN: z.hostname().toLowerCase().optional(),
  // The IPv4 host of Porkbun, because a key can be limited to the address of this machine. See docs/integrations.md.
  FLEET_PORKBUN_ADDRESS: z.url({ protocol: /^https?$/ }).default('https://api-ipv4.porkbun.com/api/json/v3'),
  /** Only the tests set it: a directory in place of both of Let's Encrypt. */
  FLEET_ACME_DIRECTORY: z.url({ protocol: /^https?$/ }).optional(),
  /** Only the tests change it. */
  FLEET_IPLOCATE_ADDRESS: z.url({ protocol: /^https?$/ }).default('https://iplocate.io/api'),
  /** Only the tests change it. */
  FLEET_MAXMIND_ADDRESS: z.url({ protocol: /^https?$/ }).default('https://updates.maxmind.com'),
  // What the installer was told, and what a new machine gets too.
  FLEET_ADMIN_USER: z
    .string()
    .regex(/^[a-z_][a-z0-9_-]*$/, 'Must be the name of a Linux user')
    .optional(),
  FLEET_ADMIN_SSH_KEYS: publicKeysSchema.default([]),
  /** Only the tests change it. */
  FLEET_TAILSCALE_ADDRESS: z.url({ protocol: /^https?$/ }).default('https://api.tailscale.com/api/v2'),
  /** Only the tests change it. */
  FLEET_DISCORD_ADDRESS: z.url({ protocol: /^https?$/ }).default('https://discord.com'),
  // From the installer. A client that was entered in Fleet comes first: `readTailscaleClient`.
  FLEET_TAILSCALE_CLIENT_ID: z.string().min(1).optional(),
  FLEET_TAILSCALE_CLIENT_SECRET: z.string().min(1).optional(),
};

export const workerSettingsSchema = z.object({
  ...sharedSettings,
  // Without it nothing is downloaded, so that tests and `pnpm dev` never ask an outside service by themselves.
  FLEET_LOCATION_DATABASE_ADDRESS: z.url({ protocol: /^https?$/ }).optional(),
  /** The roles that set up a machine. In the image it is a copy of `bootstrap/`. */
  FLEET_BOOTSTRAP_DIRECTORY: z.string().min(1).default('bootstrap'),
});

export const webSettingsSchema = z
  .object({
    ...sharedSettings,
    FLEET_HOST: z.union([z.ipv4(), z.ipv6()]).default(localAddress),
    FLEET_PORT: z.coerce.number().int().min(1).max(65535).default(defaultWebPort),
    FLEET_OWNER_LOGINS: commaSeparated(loginSchema),
    FLEET_TRUSTED_PROXIES: commaSeparated(z.union([z.ipv4(), z.ipv6(), z.literal(gatewayKeyword)])).default([
      localAddress,
      '::1',
    ]),
    FLEET_DEVELOPMENT_LOGIN: loginSchema.optional(),
    /** The image of the worker does not have this folder. */
    FLEET_SEED_DIRECTORY: z.string().min(1).default('data'),
    // What the installer was told about the machine that Fleet runs on. The form that registers it starts with this.
    FLEET_CENTRAL_NAME: machineNameSchema.optional(),
    FLEET_CENTRAL_LOCATION: locationCodeSchema.optional(),
  })
  .superRefine((settings, context) => {
    if (settings.FLEET_DEVELOPMENT_LOGIN && settings.NODE_ENV === 'production') {
      context.addIssue({
        code: 'custom',
        path: ['FLEET_DEVELOPMENT_LOGIN'],
        message: 'Signs in everyone, so it is refused unless NODE_ENV is development or test',
      });
    }
  });

export type WorkerSettings = z.infer<typeof workerSettingsSchema>;
export type WebSettings = z.infer<typeof webSettingsSchema>;

type Environment = Record<string, string | undefined>;

export const parseWorkerSettings = (environment: Environment): WorkerSettings =>
  parseSettings(workerSettingsSchema, environment);

export const parseWebSettings = (environment: Environment): WebSettings =>
  parseSettings(webSettingsSchema, environment);

function parseSettings<Schema extends z.ZodType>(schema: Schema, environment: Environment): z.infer<Schema> {
  // An empty value in a Compose or .env file means that it is not set.
  const present = Object.fromEntries(Object.entries(environment).filter(([, value]) => value !== ''));
  const result = schema.safeParse(present);
  if (!result.success) {
    // The message names the setting and never repeats its value, because it may be a secret.
    const problems = result.error.issues.map((issue) => `${issue.path[0]?.toString()}: ${issue.message}`);
    throw new Error(`Settings are missing or wrong. ${problems.join('. ')}`);
  }
  return result.data;
}

let webSettings: WebSettings | undefined;

/** The settings of the running web process. */
export function getWebSettings(): WebSettings {
  return (webSettings ??= parseWebSettings(process.env));
}

let defaultTimezone: string | undefined;

/** What counts until the owner saves another one: use `getTimezone` of `timezone.ts`. By itself, because the worker has no settings of the web process. */
export const readDefaultTimezone = (): string =>
  (defaultTimezone ??= parseSettings(z.object({ FLEET_TIMEZONE: timezoneFromInstaller }), process.env).FLEET_TIMEZONE);

export const keysDirectoryIn = (dataDirectory: string) => join(dataDirectory, 'keys');
export const queuedLoginsDirectoryIn = (dataDirectory: string) => join(dataDirectory, 'queued-logins');
/** Where `web` answers the worker. Linux cuts off the path of such a file after about 100 bytes. */
export const webSocketFileIn = (socketDirectory: string) => join(socketDirectory, 'web.sock');
export const databaseFileIn = (dataDirectory: string) => join(dataDirectory, 'fleet.sqlite');
export const integrationKeysDirectoryIn = (dataDirectory: string) => join(dataDirectory, 'integrations');
/** The private keys of certificates. Never in the folder of the backups, and never in the database. */
export const certificatesDirectoryIn = (dataDirectory: string) => join(dataDirectory, 'certificates');
export const backupDirectoryIn = (dataDirectory: string) => join(dataDirectory, 'backups');
