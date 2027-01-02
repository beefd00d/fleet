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

/** Whether Pulse can log in with a connection now. `unknown` when Pulse could not test it. */
const connectionStates = ['works', 'broken', 'unknown'] as const;
export type ConnectionState = (typeof connectionStates)[number];
export const connectionStateTexts: Record<ConnectionState, string> = {
  works: 'which currently works',
  broken: 'which currently does not work',
  unknown: 'which Pulse could not test',
};

const connectionShape = {
  id: z.string(),
  name: z.string(),
  host: z.string(),
  port: z.int(),
  state: z.enum(connectionStates).default('unknown'),
};

const trueNasLogsSchema = z.object({
  /** The log servers of Fleet that TrueNAS sends to, or will. `host` is as TrueNAS writes it, with the port. */
  servers: z.array(z.object({ name: z.string(), host: z.string(), isThere: z.boolean() })),
  /** What else TrueNAS sends its logs to. Fleet keeps all of it. */
  others: z.array(z.string()),
  turnsOnAudit: z.boolean(),
  /** Why a log server gets no logs of this system, or only some. */
  problem: z.string().nullable(),
});
export type TrueNasLogs = z.infer<typeof trueNasLogsSchema>;
export const noTrueNasLogs: TrueNasLogs = { servers: [], others: [], turnsOnAudit: false, problem: null };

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
      ...connectionShape,
      /** The owner says that it is this system. */
      isChosen: z.boolean().default(false),
    }),
    z.object({ action: z.literal('none') }),
  ]),
  /** Connections of Pulse that can be this system or another one. */
  unsure: z.array(z.object(connectionShape)).default([]),
  /** Names of other connections of this system that do not work now and stay as they are. */
  losingKey: z.array(z.string()).default([]),
  logs: trueNasLogsSchema.default(noTrueNasLogs),
  /** Why the setup cannot be done now. */
  problems: z.array(z.string()),
  notes: z.array(z.string()),
});
export type TrueNasPlan = z.infer<typeof trueNasPlanSchema>;

type Undecided = Pick<TrueNasPlan, 'key' | 'pulse' | 'unsure' | 'losingKey'>;

/** The connections of Pulse that the owner can choose from. The one that Fleet recognised is the first. */
export const listCandidates = ({ pulse, unsure }: Pick<TrueNasPlan, 'pulse' | 'unsure'>) =>
  pulse.action === 'update' ? [pulse, ...unsure] : unsure;

/** The plan after the owner said which connection of Pulse is this system. */
export function decideConnection<Plan extends Undecided>(plan: Plan, connectionId: string | null): Plan {
  if (plan.pulse.action === 'update' && plan.pulse.id === connectionId) {
    return { ...plan, pulse: { ...plan.pulse, isChosen: true } };
  }
  const chosen = plan.unsure.find(({ id }) => id === connectionId);
  if (!chosen || plan.pulse.action === 'none') return plan;
  const unsure = plan.unsure.filter((one) => one !== chosen);
  const losingKey = plan.pulse.action === 'update' ? [plan.pulse.name, ...plan.losingKey] : plan.losingKey;
  return { ...plan, pulse: { action: 'update', ...chosen, isChosen: true }, unsure, losingKey };
}

/** Why the owner has to say first which connection is this system, or null. */
export function findUndecided({ key, pulse, unsure }: Omit<Undecided, 'losingKey'>): string | null {
  if (key !== 'replace' || pulse.action === 'none' || unsure.length === 0) return null;
  if (pulse.action === 'update' && pulse.isChosen) return null;
  const names = unsure.map(({ name, state }) => `"${name}", ${connectionStateTexts[state]}`).join(' and ');
  return `Fleet would delete the API key "${pulseKeyName}" in TrueNAS, but cannot tell whether Pulse uses it for ${names}`;
}

interface SetupChoice {
  /** The owner goes on without the app, which Fleet would install or cannot. */
  withoutTailscale: boolean;
}

/** The log servers answer only on the tailnet, which TrueNAS reaches through the app. */
export const reachesLogServers = ({ tailscale }: Pick<TrueNasPlan, 'tailscale'>, { withoutTailscale }: SetupChoice) =>
  tailscale.action === 'none' || (tailscale.action === 'install' && !withoutTailscale);

/** Why not every log server gets the logs of this system, or null. */
export function findTrueNasLogsProblem(
  plan: Pick<TrueNasPlan, 'tailscale' | 'logs'>,
  choice: SetupChoice,
): string | null {
  if (plan.logs.servers.length === 0 || reachesLogServers(plan, choice)) return plan.logs.problem;
  return 'The log servers are reachable only on your tailnet, and TrueNAS reaches your tailnet only through the Tailscale app';
}

/** Every change, as the owner approves it. The job stops before a change whose text is not among the approved ones. */
export function listTrueNasChanges(plan: TrueNasPlan, choice: SetupChoice): string[] {
  const { tailscale, user, key, pulse, unsure, losingKey, logs } = plan;
  const { withoutTailscale } = choice;
  const changes: string[] = [];
  if (tailscale.action === 'install' && !withoutTailscale) {
    changes.push(
      `In TrueNAS: installs the app "Tailscale", version ${tailscale.version}, from the TrueNAS catalog, with "Userspace" off and "Host Network" on. ` +
        `It joins your tailnet as ${tailscale.hostname}, and keeps its state on the pool ${tailscale.pool}`,
    );
  }
  if (user === 'create') {
    changes.push(
      `In TrueNAS: creates the user "${pulseUsername}" without a password, in the group "${trueNasReadOnlyGroup}", which has read-only access`,
    );
  }
  if (key === 'replace') {
    const others = [...unsure.map(({ name }) => name), ...losingKey]
      .toSorted()
      .map((name) => `"${name}"`)
      .join(' and ');
    changes.push(
      `In TrueNAS: deletes the old API key "${pulseKeyName}" of that user${others && `. Anything else that uses that key stops working. In Pulse, this may be ${others}`}`,
    );
  }
  if (key !== 'none') changes.push(`In TrueNAS: creates the API key "${pulseKeyName}" for the user "${pulseUsername}"`);
  if (pulse.action === 'add') {
    changes.push(`In Pulse: adds "${pulse.name}" with that key and the certificate fingerprint`);
  }
  if (pulse.action === 'update') {
    changes.push(
      `In Pulse: changes the connection "${pulse.name}" to ${pulse.host}:${pulse.port}, ${pulse.isChosen ? 'which you identified as this system' : connectionStateTexts.broken}. It gets a working address, the user "${pulseUsername}", that key and the fingerprint, and is turned on with everything that Pulse can monitor`,
    );
  }
  if (reachesLogServers(plan, choice)) changes.push(...listLogChanges(logs));
  return changes;
}

function listLogChanges({ servers, others, turnsOnAudit }: TrueNasLogs): string[] {
  const added = servers.filter(({ isThere }) => !isThere).map(({ name, host }) => `${name} (${host})`);
  const kept = others.length > 0 ? `. It continues sending to ${others.join(' and ')}` : '';
  const alsoTo = others.length > 0 ? `, which then also reach ${others.join(' and ')}` : '';
  return [
    ...(added.length > 0 ? [`In TrueNAS: sends its logs to ${added.join(' and ')} over TCP${kept}`] : []),
    ...(turnsOnAudit ? [`In TrueNAS: also sends its audit logs, such as logins and changes${alsoTo}`] : []),
  ];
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

const whereToDelete = 'In the TrueNAS web interface, open your user menu at the top right, then "My API Keys"';

const isErased = 'Fleet has erased its copy';
const isLeft =
  'Fleet has not been able to erase its own encrypted copy yet, and keeps trying. The reason is in the worker log';

/** For a job that has ended. Null as the state means that no login with the key has said anything about it. */
export function describeTemporaryKey(
  state: TemporaryKeyState | null,
  { name, isCopyLeft }: { name: string | null; isCopyLeft: boolean },
): string {
  const key = name ? `The temporary key "${name}"` : 'The temporary key';
  const texts: Record<TemporaryKeyState, string> = {
    exists: `${key} still exists on TrueNAS, because Fleet did not delete it. ${whereToDelete}, and delete it there`,
    deleting: `Fleet told TrueNAS to delete the temporary key, but does not know whether it did. ${whereToDelete}, and delete it if it is still there`,
    deleted: `TrueNAS reported that it deleted the temporary key, but Fleet could not verify this with a login. ${whereToDelete}, and check that it is gone`,
    dead: `${key} is deleted on TrueNAS, and TrueNAS refused a login with it`,
    refused: `TrueNAS refused a login of this user with the temporary key. The key may still exist and work. ${whereToDelete}, and delete it if it is there`,
  };
  const unused = `Fleet could not log in with the temporary key, or did not get that far, and did not delete it. ${whereToDelete}, and delete it there`;
  return `${state ? texts[state] : unused}. ${isCopyLeft ? isLeft : isErased}`;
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

const longestConnectionId = 200;

export const startTrueNasSetupSchema = z.strictObject({
  /** The look whose changes the owner approves. It says where TrueNAS is, too. */
  previewJobId: idSchema,
  // Again, because Fleet forgets it after the look.
  apiKey: saveTrueNasAccessSchema.shape.apiKey,
  /** The owner installs the app by hand, or not at all. */
  withoutTailscale: z.boolean(),
  /** The connection of Pulse that the owner says is this system. */
  replacedConnectionId: z.string().max(longestConnectionId).nullable().default(null),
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
  replacedConnectionId: z.string().nullish(),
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
  | { state: 'plan'; plan: TrueNasPlan; temporaryKey: string };
