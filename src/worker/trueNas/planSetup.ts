import { isIPv6 } from 'node:net';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader } from '../../server/database/connection';
import { machine, machineAddress } from '../../server/database/schema';
import { findRoute } from '../../server/home/homeGateway';
import { PulseError } from '../../server/integrations/pulse';
import { readPulseAccess, unreadablePulseProblem } from '../../server/integrations/pulseAccess';
import {
  doesTrueNasConnectionWork,
  listTrueNasConnections,
  type SavedTrueNasConnection,
} from '../../server/integrations/pulseSetup';
import { readTailscaleClient, unreadableClientProblem } from '../../server/integrations/tailscaleAccess';
import { describeAddress } from '../../server/machines/addressScope';
import type { WorkerSettings } from '../../server/settings';
import { listTrueNasMachines } from '../../server/trueNas/trueNasSnapshot';
import { cleanText } from '../../server/trueNas/plainText';
import {
  decideConnection,
  type ConnectionState,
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
  throw new TrueNasError('answer', `${method}: TrueNAS sent a response that Fleet does not recognize`);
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
        `The app "Tailscale" is installed, but it is not running (${app.state}). Fleet does not change existing apps`,
      );
    }
    const { network, tailscale } = await askFor(client, 'app.config', appSettingsSchema, [app.name]);
    return network.host_network && !tailscale.userspace
      ? { action: 'none' }
      : blocked(
          'The app "Tailscale" is installed, but it needs "Host Network" on and "Userspace" off. Fleet does not change existing apps',
        );
  }
  const saved = readTailscaleClient(settings);
  if (saved.state === 'unreadable') return blocked(unreadableClientProblem);
  if (saved.state === 'missing') {
    return blocked('Fleet has no Tailscale OAuth client. Enter one in Settings > Integrations first');
  }
  if (!/^[a-z0-9-]+$/.test(hostname)) {
    return blocked(
      'The name of this machine contains characters that the app does not accept. Only a-z, 0-9 and "-" are allowed',
    );
  }
  const { pool } = await askFor(client, 'docker.config', z.object({ pool: text.nullable() }));
  if (!pool) {
    return blocked('TrueNAS has no pool for apps yet. Open "Apps" in TrueNAS, choose one, and check again');
  }
  const { status } = await askFor(client, 'docker.status', z.object({ status: text }));
  if (status !== runningState) return blocked(`Apps are not running in TrueNAS at the moment (${status})`);
  try {
    const parameters = [tailscaleApp, { train: appTrain }];
    const { latest_version: version } = await askFor(client, 'catalog.get_app_details', catalogEntrySchema, parameters);
    return { action: 'install', version, hostname, pool };
  } catch (error) {
    if (!(error instanceof TrueNasError)) throw error;
    return blocked('TrueNAS cannot find the app "Tailscale" in its catalog. Check that TrueNAS can reach the internet');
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
      ? { problem: `The group "${trueNasReadOnlyGroup}" does not exist, or has more than read-only permissions` }
      : { action: 'create' };
  }
  const { roles, locked } = user;
  if (locked) return { problem: `TrueNAS already has a user "${pulseUsername}", and it is locked` };
  return roles.length === 1 && roles[0] === readOnlyRole
    ? { action: 'none' }
    : {
        problem: `TrueNAS already has a user "${pulseUsername}", whose permissions are not exactly "Readonly Admin". Fleet does not change existing users`,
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
    : { problem: `TrueNAS already has an API key "${pulseKeyName}" that belongs to another user` };
}

const webSettingsSchema = z.object({ ui_httpsport: z.int().positive() });

/** The port of the web page can be another one inside than at the address that the owner entered. */
export const readWebPort = async (client: TrueNasClient) =>
  (await askFor(client, 'system.general.config', webSettingsSchema)).ui_httpsport;

const httpsPort = 443;

/** Without the scheme and path that the owner can have entered in Pulse. A port in the address wins. IPv6 gets brackets. */
function placeOf({ host: entered, port }: { host: string; port: number | null }) {
  const bare = entered
    .trim()
    .replace(/^[a-z][\w+.-]*:\/\//i, '')
    .replace(/[/?#].*$/, '');
  const authority = isIPv6(bare) ? `[${bare}]` : bare;
  const portInHost = /^(?:\[.*\]|[^:]*):(\d+)$/.exec(authority)?.[1];
  const address = `https://${authority}`;
  // This also writes each IPv6 address in one way.
  const host = URL.canParse(address) ? new URL(address).hostname : authority.toLowerCase();
  return { host: host.replace(/\.$/, ''), port: Number(portInHost ?? 0) || port || httpsPort };
}

const keyOfPlace = ({ host, port }: ReturnType<typeof placeOf>) => `${host}:${port}`;

/**
 * Where Pulse can only find this system. Another public address than the entered one can lead to another system at the
 * port of the web page, and a private one is another machine for Pulse unless Pulse runs in the same home.
 */
function listOwnPlaces(
  database: Reader,
  { machineId, address: entered, port }: SetupTarget,
  webPort: number,
): ReadonlySet<string> {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const isReachable = (address: string) => {
    const { scope } = describeAddress(address);
    if (scope !== 'private') return true;
    return target?.hosting === 'home' && findRoute(database, { machineId, host: address }).kind === 'direct';
  };
  const others = database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(and(eq(machineAddress.machineId, machineId), eq(machineAddress.status, 'active')))
    .all()
    .map(({ address }) => address)
    .filter((address) => address !== entered && describeAddress(address).scope !== 'public' && isReachable(address));
  return new Set(
    [
      ...(isReachable(entered) ? [{ host: entered, port }] : []),
      ...others.map((host) => ({ host, port: webPort })),
      ...(target?.tailnetName ? [{ host: target.tailnetName, port: webPort }] : []),
    ].map((place) => keyOfPlace(placeOf(place))),
  );
}

export interface SetupTarget {
  machineId: string;
  name: string;
  /** Where the owner says that TrueNAS is. */
  address: string;
  port: number;
  /** Of the certificate that the owner confirmed. */
  fingerprint: string;
  /** The connection of Pulse that the owner says is this system. */
  replacedConnectionId: string | null;
  /** The connection of Pulse whose change the owner approved. */
  approvedConnectionId: string | null;
}

const isSameFingerprint = (first: string, second: string) =>
  first.replaceAll(':', '').toUpperCase() === second.replaceAll(':', '').toUpperCase();

/** The names and addresses on the tailnet of the other TrueNAS systems in Fleet. Each belongs to one machine only. */
function listOtherHosts(database: Reader, machineId: string): ReadonlySet<string> {
  const others = listTrueNasMachines(database).filter(({ id }) => id !== machineId);
  return new Set(
    others
      .flatMap(({ id }) => {
        const saved = database.select().from(machine).where(eq(machine.id, id)).get();
        const addresses = database
          .select({ address: machineAddress.address })
          .from(machineAddress)
          .where(and(eq(machineAddress.machineId, id), eq(machineAddress.status, 'active')))
          .all()
          .map(({ address }) => address)
          .filter((address) => describeAddress(address).scope === 'tailnet');
        return saved?.tailnetName ? [...addresses, saved.tailnetName] : addresses;
      })
      .map((host) => placeOf({ host, port: null }).host),
  );
}

interface OwnSigns {
  fingerprint: string;
  places: ReadonlySet<string>;
  otherHosts: ReadonlySet<string>;
}

/** Sorts the connections of Pulse by whether they lead to this system. Null when Pulse reads it with one of them. */
async function tellApart(
  connections: readonly SavedTrueNasConnection[],
  works: (connection: SavedTrueNasConnection) => Promise<boolean>,
  { fingerprint, places, otherHosts }: OwnSigns,
) {
  let ownProblem: PulseError | undefined;
  const test = async (one: SavedTrueNasConnection, isAtOwnPlace: boolean): Promise<ConnectionState> => {
    try {
      return (await works(one)) ? 'works' : 'broken';
    } catch (error) {
      if (!(error instanceof PulseError)) throw error;
      // Another system must not stop this setup, whatever is wrong with it.
      if (isAtOwnPlace) ownProblem ??= error;
      return 'unknown';
    }
  };
  const broken: SavedTrueNasConnection[] = [];
  const unsure: (SavedTrueNasConnection & { state: ConnectionState })[] = [];
  const ofOtherUsers: string[] = [];
  const untested: SavedTrueNasConnection[] = [];
  for (const one of connections) {
    const isAtOwnPlace = places.has(keyOfPlace(placeOf(one)));
    const hasOwnCertificate = one.isTiedToCertificate && isSameFingerprint(one.fingerprint ?? '', fingerprint);
    // Only what cannot use the key of this system is certainly another one. A proxy can have a certificate of its own.
    const isOfOtherUser = one.username !== null && one.username !== pulseUsername;
    const isKnownOther = otherHosts.has(placeOf(one).host);
    if (isAtOwnPlace || hasOwnCertificate) {
      const state = await test(one, isAtOwnPlace);
      if (state === 'works' && (hasOwnCertificate || !one.isTiedToCertificate)) return null;
      if (state === 'broken' && isAtOwnPlace) broken.push(one);
      // One with the same certificate elsewhere can be another system: two can share a certificate.
      else if (isOfOtherUser) ofOtherUsers.push(one.name);
      else if (!isKnownOther) unsure.push({ ...one, state });
    } else if (isOfOtherUser) ofOtherUsers.push(one.name);
    else if (!isKnownOther) untested.push(one);
  }
  if (ownProblem) throw ownProblem;
  const tested = await Promise.all(untested.map(async (one) => ({ ...one, state: await test(one, false) })));
  return { broken, unsure: [...unsure, ...tested], ofOtherUsers };
}

export type PulsePlan = Pick<TrueNasPlan, 'user' | 'key' | 'pulse' | 'unsure' | 'losingKey' | 'problems' | 'notes'>;

const nothingToDo = { user: 'none', key: 'none', pulse: { action: 'none' } } as const;
const withoutChange = (problems: string[] = []): PulsePlan => ({
  ...nothingToDo,
  unsure: [],
  losingKey: [],
  problems,
  notes: [],
});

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
  if ('problem' in access) return withoutChange([access.problem]);
  let pulse: TrueNasPlan['pulse'];
  let unsure: TrueNasPlan['unsure'];
  let losingKey: string[];
  let ofOtherUsers: string[];
  try {
    const asking = { access, signal };
    const works = async ({ id, isOn }: SavedTrueNasConnection) => isOn && (await doesTrueNasConnectionWork(asking, id));
    const found = await tellApart(await listTrueNasConnections(asking), works, {
      fingerprint: target.fingerprint,
      places: listOwnPlaces(database, target, await readWebPort(client)),
      otherHosts: listOtherHosts(database, target.machineId),
    });
    if (!found) return withoutChange();
    const { replacedConnectionId, approvedConnectionId } = target;
    // More can turn out to be this system after the approval, such as when it got an address.
    const broken = found.broken.find(({ id }) => id === approvedConnectionId) ?? found.broken[0];
    pulse = broken
      ? {
          action: 'update',
          id: broken.id,
          name: broken.name,
          ...placeOf(broken),
          state: 'broken',
          isChosen: broken.id === replacedConnectionId,
        }
      : { action: 'add', name: target.name };
    unsure = found.unsure.map((one) => ({ id: one.id, name: one.name, ...placeOf(one), state: one.state }));
    losingKey = found.broken.filter((one) => one !== broken).map(({ name }) => name);
    ({ ofOtherUsers } = found);
  } catch (error) {
    if (!(error instanceof PulseError)) throw error;
    return withoutChange([error.message]);
  }
  const user = await planUser(client);
  const key = await planKey(client);
  const plan: PulsePlan = {
    user: 'action' in user ? user.action : 'none',
    key: 'action' in key ? key.action : 'none',
    pulse,
    unsure,
    losingKey,
    problems: [user, key].flatMap((one) => ('problem' in one ? [one.problem] : [])),
    notes: [],
  };
  const decided = decideConnection(plan, target.replacedConnectionId);
  if (decided.pulse.action !== 'add' || ofOtherUsers.length === 0) return decided;
  const note = `Pulse already has other TrueNAS systems: ${ofOtherUsers.join(', ')}. If one of them is this one, delete it in Pulse first, so it is not listed twice`;
  return { ...decided, notes: [note] };
}
