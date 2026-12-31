import { z } from 'zod';
import { idSchema } from './formats';
import { certificateFingerprintSchema, saveTrueNasAccessSchema } from './trueNas';

// The one time that Fleet changes a TrueNAS system: with a temporary key, after the owner saw every change.

/** Of the user that Fleet makes in TrueNAS for Pulse. */
export const pulseUsername = 'pulse';
/** Of that user's API key, so that a later setup knows the one that Fleet made. */
export const pulseKeyName = 'fleet-pulse';
export const trueNasReadOnlyGroup = 'truenas_readonly_administrators';
/** The app in the catalog of TrueNAS, which gets the same name when Fleet installs it. */
export const tailscaleApp = 'tailscale';

const versionSchema = z.string().regex(/^[\w.+-]{1,60}$/);

/** What the setup would do now. Everything in it was read by Fleet, and nothing is secret. */
export const trueNasPlanSchema = z.object({
  tailscale: z.discriminatedUnion('action', [
    z.object({
      action: z.literal('install'),
      version: versionSchema,
      hostname: z.string(),
      /** Where TrueNAS keeps its apps. */
      pool: z.string(),
    }),
    z.object({ action: z.literal('none') }),
    /** The owner has to do it by hand, or go on without it. */
    z.object({ action: z.literal('blocked'), problem: z.string() }),
  ]),
  user: z.enum(['create', 'none']),
  key: z.enum(['create', 'replace', 'none']),
  pulse: z.discriminatedUnion('action', [
    z.object({ action: z.literal('add'), name: z.string() }),
    z.object({
      action: z.literal('update'),
      id: z.string(),
      name: z.string(),
      host: z.string(),
      port: z.int(),
    }),
    z.object({ action: z.literal('none') }),
  ]),
  /** Why the setup cannot be done now. */
  problems: z.array(z.string()),
  notes: z.array(z.string()),
});
export type TrueNasPlan = z.infer<typeof trueNasPlanSchema>;

/** Every change, as the owner approves it. The job stops before a change whose text is not among the approved ones. */
export function listTrueNasChanges(
  { tailscale, user, key, pulse }: TrueNasPlan,
  { withoutTailscale }: { withoutTailscale: boolean },
): string[] {
  const changes: string[] = [];
  if (tailscale.action === 'install' && !withoutTailscale) {
    changes.push(
      `In TrueNAS: installs the app "Tailscale", version ${tailscale.version}, from the catalog of TrueNAS, with "Userspace" off and "Host Network" on. ` +
        `It joins your tailnet as ${tailscale.hostname}, and keeps its state on the pool ${tailscale.pool}`,
    );
  }
  if (user === 'create') {
    changes.push(
      `In TrueNAS: creates the user "${pulseUsername}" without a password, in the group "${trueNasReadOnlyGroup}", which may only look`,
    );
  }
  if (key === 'replace') changes.push(`In TrueNAS: deletes the old API key "${pulseKeyName}" of that user`);
  if (key !== 'none') changes.push(`In TrueNAS: creates the API key "${pulseKeyName}" for the user "${pulseUsername}"`);
  if (pulse.action === 'add') {
    changes.push(`In Pulse: adds "${pulse.name}" with that key and the fingerprint of the certificate`);
  }
  if (pulse.action === 'update') {
    changes.push(
      `In Pulse: changes the connection "${pulse.name}" to ${pulse.host}:${pulse.port}, which does not work now. It gets an address that works, the user "${pulseUsername}", that key and the fingerprint, and is turned on with all that Pulse can watch`,
    );
  }
  return changes;
}

/** What Fleet knows about the temporary key on TrueNAS. */
export const temporaryKeyStates = [
  /** It worked, and Fleet has not asked TrueNAS to delete it. */
  'exists',
  /** Fleet has asked, and has no answer. */
  'deleting',
  /** TrueNAS said that it deleted the key, and no login has shown it yet. */
  'deleted',
  /** TrueNAS deleted it, and then refused a login with it. */
  'dead',
  /** TrueNAS refused it before Fleet asked to delete it. */
  'refused',
] as const;
export type TemporaryKeyState = (typeof temporaryKeyStates)[number];

const whereToDelete = 'In the web page of TrueNAS, open the menu of your user at the top right, then "My API Keys"';

const isErased = 'Fleet has erased its copy';

/** For a job that has ended. Null as the state means that no login with the key has said anything about it. */
export function describeTemporaryKey(state: TemporaryKeyState | null, name: string | null): string {
  const key = name ? `The temporary key "${name}"` : 'The temporary key';
  const texts: Record<TemporaryKeyState, string> = {
    exists: `${key} still exists on TrueNAS, because Fleet did not delete it. ${whereToDelete}, and delete it there`,
    deleting: `Fleet asked TrueNAS to delete the temporary key and does not know whether it did. ${whereToDelete}, and delete it if it is still there`,
    deleted: `TrueNAS says that it deleted the temporary key, but Fleet could not prove it with a login. ${whereToDelete}, and check that it is gone`,
    dead: `${key} is deleted on TrueNAS, and TrueNAS refused a login with it`,
    refused: `TrueNAS refused a login of this user with the temporary key. The key can still be there and work. ${whereToDelete}, and delete it if it is there`,
  };
  const unused = `Fleet could not log in with the temporary key, or did not get that far, and did not delete it. ${whereToDelete}, and delete it there`;
  return `${state ? texts[state] : unused}. ${isErased}`;
}

/** Held sealed for one job, and never in the database. */
export const temporaryKeySchema = z.strictObject({ temporaryKey: saveTrueNasAccessSchema.shape.apiKey });
export type TemporaryKey = z.infer<typeof temporaryKeySchema>;

const placeShape = saveTrueNasAccessSchema.pick({ machineId: true, address: true, port: true }).shape;

export const readTrueNasCertificateSchema = z.strictObject(placeShape);
export type TrueNasPlace = z.infer<typeof readTrueNasCertificateSchema>;

export const previewTrueNasSetupSchema = z.strictObject({
  ...placeShape,
  username: saveTrueNasAccessSchema.shape.username,
  apiKey: saveTrueNasAccessSchema.shape.apiKey,
  /** The one that the owner confirmed. The key goes to no other. */
  fingerprint: certificateFingerprintSchema,
});
export type TrueNasPreviewStart = z.infer<typeof previewTrueNasSetupSchema>;

export const startTrueNasSetupSchema = z.strictObject({
  /** The look whose changes the owner approves. It says where TrueNAS is, too. */
  previewJobId: idSchema,
  // Again, because Fleet forgets it after the look.
  apiKey: saveTrueNasAccessSchema.shape.apiKey,
  /** The owner installs the app by hand, or not at all. */
  withoutTailscale: z.boolean(),
});
export type TrueNasSetupStart = z.infer<typeof startTrueNasSetupSchema>;

/** What `job.parameters` keeps of a look or a setup. */
export const trueNasJobSchema = z.object({
  address: placeShape.address,
  port: z.int(),
  /** Missing while only the certificate is read. */
  username: z.string().optional(),
  /** The one that the owner confirmed, or that TrueNAS showed when only the certificate was read. */
  fingerprint: certificateFingerprintSchema.optional(),
  /** What a look found, or what the owner approved. */
  plan: trueNasPlanSchema.optional(),
  withoutTailscale: z.boolean().optional(),
  /** Of the temporary key in TrueNAS. */
  keyName: z.string().optional(),
  temporaryKey: z.enum(temporaryKeyStates).optional(),
});
export type TrueNasJob = z.infer<typeof trueNasJobSchema>;

/** For the page, while and after the worker looks. */
export type TrueNasLook =
  | { state: 'looking' }
  /** `temporaryKey` says what is true about the key. */
  | { state: 'failed'; problem: string; temporaryKey: string | null }
  | { state: 'certificate'; fingerprint: string }
  | { state: 'plan'; plan: TrueNasPlan };
