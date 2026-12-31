import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { PulseError } from '../../server/integrations/pulse';
import { readPulseAccess, unreadablePulseProblem } from '../../server/integrations/pulseAccess';
import { doesTrueNasConnectionWork, listTrueNasConnections } from '../../server/integrations/pulseSetup';
import { readTailscaleClient, unreadableClientProblem } from '../../server/integrations/tailscaleAccess';
import type { WorkerSettings } from '../../server/settings';
import { cleanText } from '../../server/trueNas/plainText';
import {
  pulseKeyName,
  pulseUsername,
  tailscaleApp,
  trueNasReadOnlyGroup,
  type PulseAccess,
  type TrueNasPlan,
} from '../../shared';
import { TrueNasError, type TrueNasClient } from './trueNasClient';

export const appTrain = 'community';
export const runningState = 'RUNNING';
const readOnlyRole = 'READONLY_ADMIN';
const longestName = 200;
const text = z.string().transform((value) => cleanText(value, longestName));

/** Asks for something, and throws a `TrueNasError` when the answer is another one than Fleet knows. */
export async function askFor<Schema extends z.ZodType>(
  client: TrueNasClient,
  method: string,
  schema: Schema,
  parameters: unknown[] = [],
): Promise<z.infer<Schema>> {
  const { success, data } = schema.safeParse(await client.call(method, parameters));
  if (success) return data;
  // Never what TrueNAS said, because it can have a key in it.
  throw new TrueNasError('answer', `${method}: TrueNAS gave an answer that Fleet does not know`);
}

const appsSchema = z.array(
  z.object({ name: z.string(), state: text, metadata: z.object({ name: z.string().nullish() }).nullish() }),
);
// The settings of the app have its Tailscale key too, which must go no further than here.
const appSettingsSchema = z.object({
  network: z.object({ host_network: z.boolean() }),
  tailscale: z.object({ userspace: z.boolean() }),
});
const catalogEntrySchema = z.object({ latest_version: z.string().regex(/^[\w.+-]{1,60}$/) });

type TailscalePlan = TrueNasPlan['tailscale'];
const blocked = (problem: string): TailscalePlan => ({ action: 'blocked', problem });

export async function findTailscaleApp(client: TrueNasClient) {
  const apps = await askFor(client, 'app.query', appsSchema, [[], { select: ['name', 'state', 'metadata'] }]);
  return apps.find(({ name, metadata }) => name === tailscaleApp || metadata?.name === tailscaleApp);
}

export async function planTailscale(
  client: TrueNasClient,
  settings: WorkerSettings,
  hostname: string,
): Promise<TailscalePlan> {
  const app = await findTailscaleApp(client);
  if (app) {
    if (app.state !== runningState) {
      return blocked(
        `The app "Tailscale" is there, but it does not run (${app.state}). Fleet changes no app that is there already`,
      );
    }
    const { network, tailscale } = await askFor(client, 'app.config', appSettingsSchema, [app.name]);
    return network.host_network && !tailscale.userspace
      ? { action: 'none' }
      : blocked(
          'The app "Tailscale" is there, but it needs "Host Network" on and "Userspace" off. Fleet changes no app that is there already',
        );
  }
  const saved = readTailscaleClient(settings);
  if (saved.state === 'unreadable') return blocked(unreadableClientProblem);
  if (saved.state === 'missing') {
    return blocked('Fleet has no client of Tailscale. Enter one in Settings > Integrations first');
  }
  if (!/^[a-z0-9-]+$/.test(hostname)) {
    return blocked('The name of this machine has signs that the app does not take. Only a-z, 0-9 and "-" work');
  }
  const { pool } = await askFor(client, 'docker.config', z.object({ pool: text.nullable() }));
  if (!pool) {
    return blocked('TrueNAS has no pool for apps yet. Open "Apps" in TrueNAS, choose one, and look again');
  }
  const { status } = await askFor(client, 'docker.status', z.object({ status: text }));
  if (status !== runningState) return blocked(`The apps of TrueNAS do not run now (${status})`);
  try {
    const parameters = [tailscaleApp, { train: appTrain }];
    const { latest_version: version } = await askFor(client, 'catalog.get_app_details', catalogEntrySchema, parameters);
    return { action: 'install', version, hostname, pool };
  } catch (error) {
    if (!(error instanceof TrueNasError)) throw error;
    return blocked('TrueNAS cannot give the app "Tailscale" from its catalog. Check that TrueNAS reaches the internet');
  }
}

const groupsSchema = z.array(z.object({ id: z.int(), roles: z.array(z.string()) }));

/** Null when the group may do more than look, or is not there. */
export async function findReadOnlyGroup(client: TrueNasClient): Promise<number | null> {
  const [group] = await askFor(client, 'group.query', groupsSchema, [
    [['group', '=', trueNasReadOnlyGroup]],
    { select: ['id', 'roles'] },
  ]);
  return group?.roles.length === 1 && group.roles[0] === readOnlyRole ? group.id : null;
}

const usersSchema = z.array(z.object({ roles: z.array(z.string()), locked: z.boolean() }));

type Planned<Action> = { action: Action } | { problem: string };

async function planUser(client: TrueNasClient): Promise<Planned<TrueNasPlan['user']>> {
  const [user] = await askFor(client, 'user.query', usersSchema, [
    [['username', '=', pulseUsername]],
    { select: ['roles', 'locked'] },
  ]);
  if (!user) {
    return (await findReadOnlyGroup(client)) === null
      ? { problem: `The group "${trueNasReadOnlyGroup}" is not there, or may do more than look` }
      : { action: 'create' };
  }
  const { roles, locked } = user;
  if (locked) return { problem: `TrueNAS has a user "${pulseUsername}" already, and it is locked` };
  return roles.length === 1 && roles[0] === readOnlyRole
    ? { action: 'none' }
    : {
        problem: `TrueNAS has a user "${pulseUsername}" already, whose rights are not exactly "Readonly Admin". Fleet changes no user that is there already`,
      };
}

const keysSchema = z.array(z.object({ id: z.int(), name: text, username: z.string().nullable() }));
/** Without this, the answer has the hash of every key. */
const keyFields = { select: ['id', 'name', 'username'] };

export const listKeys = (client: TrueNasClient, filter: [field: string, operator: string, value: unknown]) =>
  askFor(client, 'api_key.query', keysSchema, [[filter], keyFields]);

async function planKey(client: TrueNasClient): Promise<Planned<TrueNasPlan['key']>> {
  const [key] = await listKeys(client, ['name', '=', pulseKeyName]);
  if (!key) return { action: 'create' };
  // The key of a user that was deleted has none any more, and does not work.
  return key.username === null || key.username === pulseUsername
    ? { action: 'replace' }
    : { problem: `TrueNAS has an API key "${pulseKeyName}" of another user already` };
}

const webSettingsSchema = z.object({ ui_httpsport: z.int().positive() });

/** The port of the web page can be another one inside than at the address that the owner entered. */
export const readWebPort = async (client: TrueNasClient) =>
  (await askFor(client, 'system.general.config', webSettingsSchema)).ui_httpsport;

const httpsPort = 443;

/** Without the scheme and path that the owner can have entered in Pulse. A port in the address wins. */
function placeOf({ host: entered, port }: { host: string; port: number | null }) {
  const [host = '', portInHost] = entered
    .replace(/^\w+:\/\//, '')
    .replace(/\/.*$/, '')
    .toLowerCase()
    .split(':');
  return { host, port: Number(portInHost ?? 0) || port || httpsPort };
}

/** Where this system is for Pulse. At another port of the same public address it can be another system. */
function listOwnPlaces(
  database: Reader,
  { machineId, address: entered, port }: SetupTarget,
  webPort: number,
): ReadonlySet<string> {
  const addresses = database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.status, 'active')))
    .all()
    .map(({ address }) => address);
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const others = [...addresses, ...(target?.tailnetName ? [target.tailnetName.toLowerCase()] : [])];
  return new Set([
    `${entered}:${port}`,
    ...others.filter((host) => host !== entered).map((host) => `${host}:${webPort}`),
  ]);
}

export interface SetupTarget {
  machineId: string;
  name: string;
  /** Where the owner says that TrueNAS is. */
  address: string;
  port: number;
}

export type PulsePlan = Pick<TrueNasPlan, 'user' | 'key' | 'pulse' | 'problems' | 'notes'>;

const nothingToDo = { user: 'none', key: 'none', pulse: { action: 'none' }, problems: [], notes: [] } as const;

export function openPulse(settings: WorkerSettings): PulseAccess | { problem: string } {
  const saved = readPulseAccess(settings);
  if (saved.state === 'set') return saved.access;
  return {
    problem:
      saved.state === 'missing'
        ? 'Fleet has no access to Pulse. Enter it in Settings > Integrations first'
        : unreadablePulseProblem,
  };
}

/** The user, its key and the connection are one thing: when Pulse reads the system already, none of them is needed. */
export async function planPulse(
  client: TrueNasClient,
  { database, settings, signal }: { database: Database; settings: WorkerSettings; signal: AbortSignal },
  target: SetupTarget,
): Promise<PulsePlan> {
  const access = openPulse(settings);
  if ('problem' in access) return { ...nothingToDo, problems: [access.problem], notes: [] };
  let pulse: TrueNasPlan['pulse'];
  let others: string[];
  try {
    const asking = { access, signal };
    const connections = await listTrueNasConnections(asking);
    const places = listOwnPlaces(database, target, await readWebPort(client));
    const own = connections.filter((one) => {
      const { host, port } = placeOf(one);
      return places.has(`${host}:${port}`);
    });
    for (const { id, isOn } of own)
      if (isOn && (await doesTrueNasConnectionWork(asking, id))) return { ...nothingToDo, problems: [], notes: [] };
    const [broken] = own;
    pulse = broken
      ? { action: 'update', id: broken.id, name: broken.name, ...placeOf(broken) }
      : { action: 'add', name: target.name };
    others = connections.filter((one) => !own.includes(one)).map((one) => one.name);
  } catch (error) {
    if (!(error instanceof PulseError)) throw error;
    return { ...nothingToDo, problems: [error.message], notes: [] };
  }
  const user = await planUser(client);
  const key = await planKey(client);
  return {
    user: 'action' in user ? user.action : 'none',
    key: 'action' in key ? key.action : 'none',
    pulse,
    problems: [user, key].flatMap((one) => ('problem' in one ? [one.problem] : [])),
    notes:
      pulse.action === 'add' && others.length > 0
        ? [
            `Pulse has other TrueNAS systems already: ${others.join(', ')}. If one of them is this one, add its address to this machine first, so that it is not there twice`,
          ]
        : [],
  };
}
