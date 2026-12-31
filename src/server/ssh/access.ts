import { and, asc, desc, eq, gt, inArray, ne, or, sql } from 'drizzle-orm';
import {
  defaultSshPort,
  findSetupExclusion,
  fleetSshPort,
  isProxmoxNode,
  refusedLoginMinutes,
  setupJobTypes,
  type AddressFamily,
  type MachineAccess,
  type PreviousFingerprint,
  type SshAccessStatus,
  type SshMethod,
} from '../../shared';
import type { Database, Reader, Transaction } from '../database/connection';
import { event, job, jobStep, machine, machineAddress, role, sshAccess } from '../database/schema';
import { recordEvent } from '../events/events';
import { findRoute, findRouteIntoHome, type Route } from '../home/homeGateway';
import { groupByMachine } from '../machines/groupByMachine';
import { jobParametersSchema, saveJobParameters } from '../jobs/jobParameters';
import { describeAddress } from '../machines/addressScope';
import { readMainRoleCode } from '../machines/mainRole';
import type { SecretSettings } from '../secrets/queuedLogins';
import { fingerprintOf } from './fingerprint';
import { readFleetPublicKeys } from './fleetKeys';

export const rootUser = 'root';
const millisecondsPerMinute = 60_000;

type AccessRow = typeof sshAccess.$inferSelect;
/** The route is looked up each time and never saved, because the owner can make another machine the home gateway. */
export type Access = AccessRow & { route: Route };

const withRoute = (database: Reader, row: AccessRow): Access => ({ ...row, route: findRoute(database, row) });

export interface AccessSettings extends SecretSettings {
  FLEET_ADMIN_USER?: string | undefined;
  FLEET_ADMIN_SSH_KEYS: string[];
}

const lifecyclesToSetUp: readonly string[] = ['draft', 'bootstrapping', 'failed'];

const findLastSetup = (database: Reader, machineId: string) =>
  database
    .select({ status: job.status })
    .from(job)
    .where(and(eq(job.machineId, machineId), inArray(job.type, setupJobTypes)))
    .orderBy(desc(job.createdAt))
    .get();

/**
 * After a new installation the next setup fails at one login, and the others only look as if they still work. With a
 * login over the tailnet only that one counts, because the public ones do not answer once public SSH is closed.
 */
function isLostToFleet(database: Reader, machineId: string, ways: Access[]) {
  const isLost = ({ status }: Access) => status === 'unreachable' || status === 'host_key_changed';
  const tailnetWays = ways.filter(({ host }) => describeAddress(host).scope === 'tailnet');
  // An address from before the machine joined again stays on the list, so all of them must be lost.
  const hasLostLogin = tailnetWays.length > 0 ? tailnetWays.every(isLost) : ways.some(isLost);
  return hasLostLogin && findLastSetup(database, machineId)?.status === 'failed';
}

/** `findSetupExclusion` for a job that ran before, because the kind or the main role can be another one since then. */
export function findSystemProblemOf(database: Reader, machineId: string): string | null {
  const found = database
    .select({ kind: machine.kind, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();
  return found ? findSetupExclusion(found.kind, found.mainRoleCode) : 'This machine no longer exists';
}

/** Why a machine cannot be set up, or null. */
export function findSetupProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const found = database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();
  if (!found) return 'This machine no longer exists';
  const { target, mainRoleCode } = found;
  if (target.isCentral) return 'Fleet runs on this machine. The installer sets it up';
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  const isActive = target.lifecycle === 'active';
  const ways = listAccess(database, machineId);
  if (isActive && ways.some(({ status }) => status === 'working') && !isLostToFleet(database, machineId, ways)) {
    return 'This machine is set up already. Run its last setup again from Jobs';
  }
  if (!isActive && !lifecyclesToSetUp.includes(target.lifecycle)) return 'This machine is not ready to be set up';
  if (!settings.FLEET_SECRET_KEY || !settings.FLEET_ADMIN_USER || settings.FLEET_ADMIN_SSH_KEYS.length === 0) {
    return 'Fleet does not have the settings for this yet. Run install.sh for the central machine again';
  }
  if (!readFleetPublicKeys(database)) return "Fleet's SSH keys are not ready yet. Try again in a minute";
  return null;
}

export const countRefusedLogins = (database: Reader, machineId: string): number =>
  database
    .select({ id: event.id })
    .from(event)
    .where(
      and(
        eq(event.machineId, machineId),
        eq(event.type, 'login_refused'),
        gt(event.createdAt, new Date(Date.now() - refusedLoginMinutes * millisecondsPerMinute)),
      ),
    )
    .all().length;

export function readMachineAccess(
  database: Database,
  machineId: string,
  settings: AccessSettings,
): MachineAccess | null {
  if (!database.select({ id: machine.id }).from(machine).where(eq(machine.id, machineId)).get()) return null;
  return {
    problem: findSetupProblem(database, machineId, settings),
    refusedLogins: countRefusedLogins(database, machineId),
    publicKeys: readFleetPublicKeys(database),
    fleetAddresses: { ipv4: findFleetAddress(database, 'ipv4'), ipv6: findFleetAddress(database, 'ipv6') },
    canUseTailscaleSsh: canUseTailscaleSsh(database, machineId),
    newAddressId: findNewAddress(database, machineId),
    homeGateway: readHomeGateway(database, machineId),
    ways: listAccess(database, machineId).map((access) => {
      const { host, port, username, status } = access;
      const method = isTailscaleSsh(database, access) ? 'tailscale_ssh' : access.method;
      const shownKey = readShownHostKey(database, access);
      return {
        host,
        port,
        username,
        method,
        fingerprint: shownKey && fingerprintOf(shownKey),
        previous: status === 'host_key_changed' ? describePrevious(database, access, shownKey) : null,
        hasWorked: shownKey !== null && hasLoggedInWith(database, machineId, shownKey),
        status,
      };
    }),
  };
}

/** For a machine at home whose home has a gateway that Fleet can use. */
function readHomeGateway(database: Reader, machineId: string): MachineAccess['homeGateway'] {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (target?.hosting !== 'home' || target.isHomeGateway) return null;
  const route = findRouteIntoHome(database, target);
  return route.kind === 'gateway' ? { name: route.gateway.name } : null;
}

function findNewAddress(database: Reader, machineId: string): string | null {
  const [lastTry] = listAccess(database, machineId);
  if (!lastTry || lastTry.status === 'working') return null;
  const added = database
    .select({ id: machineAddress.id })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.source, 'entered'),
        eq(machineAddress.status, 'active'),
        inArray(machineAddress.scope, ['public', 'tailnet', 'lan']),
        gt(machineAddress.firstSeenAt, lastTry.updatedAt),
      ),
    )
    .orderBy(desc(machineAddress.firstSeenAt))
    .limit(1)
    .get();
  return added?.id ?? null;
}

/** The primary public address of the central machine. Detection prefers the one that its traffic goes out from. */
const findFleetAddress = (database: Reader, family: AddressFamily): string | null =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(
      and(
        eq(machine.isCentral, true),
        eq(machineAddress.family, family),
        eq(machineAddress.scope, 'public'),
        eq(machineAddress.isPrimary, true),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get()?.address ?? null;

function describePrevious(database: Reader, access: Access, shownKey: string | null): PreviousFingerprint | null {
  const known = findKnownFingerprint(database, access);
  return known && shownKey && known.fingerprint !== fingerprintOf(shownKey) ? known : null;
}

/**
 * The host key that the machine showed last. After a change the row keeps what it had, until the owner sends a login
 * with the new one.
 */
export function readShownHostKey(database: Reader, { id, machineId, status, hostKey }: Access): string | null {
  if (status !== 'host_key_changed') return hostKey;
  const lastRead = database
    .select({ parameters: job.parameters })
    .from(job)
    .where(
      and(
        eq(job.machineId, machineId),
        eq(job.type, 'read_host_key'),
        eq(job.status, 'succeeded'),
        eq(sql`json_extract(${job.parameters}, '$.accessId')`, id),
      ),
    )
    .orderBy(desc(job.finishedAt))
    .limit(1)
    .get();
  return jobParametersSchema.safeParse(lastRead?.parameters).data?.changedHostKey ?? hostKey;
}

/** Never by the time alone, because `findWayIn` takes the first of equal ways, and each query has to find the same one. */
const lastUsedFirst = [desc(sshAccess.updatedAt), asc(sshAccess.host), asc(sshAccess.port), asc(sshAccess.username)];

/** The one that was used last comes first. */
export const listAccess = (database: Reader, machineId: string): Access[] =>
  database
    .select()
    .from(sshAccess)
    .where(eq(sshAccess.machineId, machineId))
    .orderBy(...lastUsedFirst)
    .all()
    .map((row) => withRoute(database, row));

export const findAccess = (database: Reader, { machineId, host, port, username }: Way): Access | undefined =>
  listAccess(database, machineId).find(
    (access) => access.host === host && access.port === port && access.username === username,
  );

/** The jobs of a machine that logged in, with the `fingerprint` that the machine had to show for it. */
const isLoginThatWorked = (database: Reader, machineId: string) =>
  and(
    eq(job.machineId, machineId),
    sql`json_extract(${job.parameters}, '$.fingerprint') is not null`,
    or(
      sql`json_extract(${job.parameters}, '$.hasLoggedIn')`,
      // Jobs of older versions have only this. Each of them logged in during its first step.
      inArray(
        job.id,
        database
          .select({ id: jobStep.jobId })
          .from(jobStep)
          .where(and(eq(jobStep.order, 0), eq(jobStep.status, 'succeeded'))),
      ),
    ),
  );

/**
 * Whether a login to this machine has worked with this host key. The jobs are asked too, because the status of a way
 * no longer says so after a test, or once the way was closed or answered with another key.
 */
function hasLoggedInWith(database: Reader, machineId: string, hostKey: string): boolean {
  if (listAccess(database, machineId).some((access) => access.hostKey === hostKey && isUsable(access))) return true;
  const isThisKey = eq(sql`json_extract(${job.parameters}, '$.fingerprint')`, fingerprintOf(hostKey));
  const login = database
    .select({ id: job.id })
    .from(job)
    .where(and(isLoginThatWorked(database, machineId), isThisKey))
    .limit(1)
    .get();
  return login !== undefined;
}

function findLastLogin(database: Reader, machineId: string) {
  const last = database
    .select({ parameters: job.parameters })
    .from(job)
    .where(isLoginThatWorked(database, machineId))
    .orderBy(desc(job.createdAt))
    .limit(1)
    .get();
  const { fingerprint, accessId } = jobParametersSchema.safeParse(last?.parameters).data ?? {};
  // A new setup removes the other ways, but not what is known from them.
  return fingerprint ? { fingerprint, access: accessId ? readAccess(database, accessId) : undefined } : undefined;
}

/** False for a key that an older version of Fleet copied from another address before any login. */
const wasReadThere = (database: Reader, { id, machineId, hostKey }: KnownAccess): boolean =>
  database
    .select({ parameters: job.parameters })
    .from(job)
    .where(
      and(
        eq(job.machineId, machineId),
        eq(job.type, 'read_host_key'),
        eq(job.status, 'succeeded'),
        eq(sql`json_extract(${job.parameters}, '$.accessId')`, id),
      ),
    )
    .all()
    .some(({ parameters }) => {
      const { changedHostKey } = jobParametersSchema.safeParse(parameters).data ?? {};
      return changedHostKey === undefined || changedHostKey === hostKey;
    });

type KnownAccess = Access & { hostKey: string };

/**
 * What an answer at this address and port is compared with. All addresses of a machine lead to the same SSH server, so a
 * key with which a login has worked counts for each of them. A key that was only read says nothing about another
 * address, because it can belong to a stranger whose address was typed by mistake.
 */
function findKnownFingerprint(database: Reader, way: Way): PreviousFingerprint | undefined {
  const isHere = ({ host, port }: Pick<Way, 'host' | 'port'>) => host === way.host && port === way.port;
  const known = listAccess(database, way.machineId).filter((access): access is KnownAccess => access.hostKey !== null);
  const here = known
    .filter(isHere)
    .sort((first, second) => Number(second.username === way.username) - Number(first.username === way.username));
  const describe = (fingerprint: string, access: Access | undefined): PreviousFingerprint => {
    if (!access) return { fingerprint, elsewhere: 'forgotten' };
    return { fingerprint, elsewhere: isHere(access) ? null : { host: access.host, port: access.port } };
  };

  const provenHere = here.find(({ hostKey }) => hasLoggedInWith(database, way.machineId, hostKey));
  if (provenHere) return describe(fingerprintOf(provenHere.hostKey), provenHere);
  const lastLogin = findLastLogin(database, way.machineId);
  if (lastLogin) return describe(lastLogin.fingerprint, lastLogin.access);
  const other = known.find(isUsable) ?? here.find((access) => wasReadThere(database, access));
  return other && describe(fingerprintOf(other.hostKey), other);
}

/**
 * Saves the host key that a machine showed when it was asked without a login. One that is not the known one is only
 * noted in the job, so that the change is not forgotten. Returns the fingerprint of the known one then, else null.
 */
export function saveReadHostKey(
  transaction: Transaction,
  { jobId, access, hostKey }: { jobId: string; access: Access; hostKey: string },
): string | null {
  const known = findKnownFingerprint(transaction, access);
  const hasChanged = known !== undefined && known.fingerprint !== fingerprintOf(hostKey);
  // A reading that runs again starts with what the one before it found.
  saveJobParameters(transaction, jobId, { changedHostKey: hasChanged ? hostKey : undefined });
  if (hasChanged) {
    setAccessStatus(transaction, access.id, 'host_key_changed');
    return known.fingerprint;
  }
  saveAccess(transaction, access, { method: access.method, status: access.status, hostKey });
  return null;
}

const canUseTailscaleSsh = (database: Reader, machineId: string) =>
  !isProxmoxNode(readMainRoleCode(database, machineId));

/**
 * Whether Tailscale answers there and not the SSH server of the machine, as far as Fleet can know without asking: it
 * takes port 22 of the tailnet address when it is on. Only IPv4, because the firewall of the central machine lets no more
 * through. No other login is accepted there, so that this answer is the same for every job.
 */
export function isTailscaleSsh(database: Reader, { machineId, host, port, username }: Way): boolean {
  const { scope, family } = describeAddress(host);
  if (port !== defaultSshPort || username !== rootUser || scope !== 'tailnet' || family !== 'ipv4') return false;
  return canUseTailscaleSsh(database, machineId);
}

export function readAccess(database: Reader, accessId: string): Access | undefined {
  const row = database.select().from(sshAccess).where(eq(sshAccess.id, accessId)).get();
  return row && withRoute(database, row);
}

interface Way {
  machineId: string;
  host: string;
  port: number;
  username: string;
}

interface WayResult {
  /** `fleet_key` also for Tailscale SSH: Fleet gets in without anything from the owner. See `isTailscaleSsh`. */
  method: SshMethod;
  status: SshAccessStatus;
  hostKey: string | null;
}

/** Adds a way in, or changes what is known about it. */
export function saveAccess(
  database: Pick<Database, 'insert' | 'select'>,
  { machineId, host, port, username }: Way,
  result: WayResult,
): Access {
  const row = database
    .insert(sshAccess)
    .values({ machineId, host, port, username, ...result })
    .onConflictDoUpdate({
      target: [sshAccess.machineId, sshAccess.host, sshAccess.port, sshAccess.username],
      set: { ...result, updatedAt: new Date() },
    })
    .returning()
    .get();
  return withRoute(database, row);
}

export const setAccessStatus = (database: Pick<Database, 'update'>, accessId: string, status: SshAccessStatus) =>
  database.update(sshAccess).set({ status }).where(eq(sshAccess.id, accessId)).run();

/** Only for a way that worked before. What was never proven stays untested, so that no other login is tried in its place. */
export const markUnreachable = (database: Pick<Database, 'update'>, accessId: string) =>
  database
    .update(sshAccess)
    .set({ status: 'unreachable' })
    .where(and(eq(sshAccess.id, accessId), eq(sshAccess.status, 'working')))
    .run();

/** For a setup that starts from the beginning: what worked before may belong to a system that is gone. */
export const forgetOtherAccess = (database: Pick<Database, 'delete'>, { id, machineId }: Access) =>
  database
    .delete(sshAccess)
    .where(and(eq(sshAccess.machineId, machineId), ne(sshAccess.id, id)))
    .run();

const usableStatuses: readonly SshAccessStatus[] = ['working', 'unreachable'];

/** Whether Fleet got in there by itself, as far as is known. */
export const isUsable = ({ method, status }: Pick<Access, 'method' | 'status'>) =>
  method === 'fleet_key' && usableStatuses.includes(status);

/** Whether the user can become root without a password: root, or the admin user on the port that only Fleet opens. */
const needsNoPassword = ({ username, port }: Pick<Access, 'username' | 'port'>, adminUser: string | undefined) =>
  username === rootUser || (username === adminUser && port === fleetSshPort);

/**
 * The best way in with Fleet's key: one that worked the last time before one that did not answer, then over the
 * tailnet, then as the admin user, then the first login. The two in the middle stay open when root and public SSH are
 * closed.
 */
function chooseWayIn<Row extends AccessRow>(ways: Row[], adminUser: string | undefined): Row | undefined {
  const rank = (access: Row) =>
    (access.status === 'working' ? 4 : 0) +
    (describeAddress(access.host).scope === 'tailnet' ? 2 : 0) +
    (access.username === adminUser ? 1 : 0);
  return ways.filter(isUsable).sort((first, second) => rank(second) - rank(first))[0];
}

export const findWayIn = (database: Reader, machineId: string, adminUser: string | undefined): Access | undefined =>
  chooseWayIn(listAccess(database, machineId), adminUser);

/** Whether Fleet can become root on the machine without anything from the owner. */
export function canLogInAlone(database: Reader, machineId: string, adminUser: string | undefined): boolean {
  const wayIn = findWayIn(database, machineId, adminUser);
  return Boolean(wayIn && needsNoPassword(wayIn, adminUser));
}

/** The machines for which `canLogInAlone` is true, read at once. */
export function listMachinesWithLogin(database: Reader, adminUser: string | undefined): ReadonlySet<string> {
  const rows = database
    .select()
    .from(sshAccess)
    .orderBy(...lastUsedFirst)
    .all();
  const ways = groupByMachine(rows);
  return new Set(
    [...ways].flatMap(([machineId, own]) => {
      const wayIn = chooseWayIn(own, adminUser);
      return wayIn && needsNoPassword(wayIn, adminUser) ? [machineId] : [];
    }),
  );
}

/** Counted from the events, because the owner sees them there too. */
export function recordRefusedLogin(database: Pick<Database, 'insert'>, { machineId, host, username }: Way) {
  const message = `${host} refused Fleet's login as ${username}`;
  recordEvent(database, { machineId, type: 'login_refused', message, actor: 'fleet' });
}

export const findActiveAddress = (database: Reader, machineId: string, addressId: string) =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.id, addressId),
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.status, 'active'),
      ),
    )
    .get()?.address;
