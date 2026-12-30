import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm';
import {
  defaultSshPort,
  findSetupExclusion,
  fleetSshPort,
  isProxmoxNode,
  refusedLoginMinutes,
  setupJobTypes,
  type AddressFamily,
  type MachineAccess,
  type SshAccessStatus,
  type SshMethod,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { event, job, machine, machineAddress, role, sshAccess } from '../database/schema';
import { recordEvent } from '../events/events';
import { jobParametersSchema } from '../jobs/jobParameters';
import { describeAddress } from '../machines/addressScope';
import { readMainRoleCode } from '../machines/mainRole';
import type { SecretSettings } from '../secrets/queuedLogins';
import { fingerprintOf } from './fingerprint';
import { readFleetPublicKeys } from './fleetKeys';

export const rootUser = 'root';
const millisecondsPerMinute = 60_000;

export type Access = typeof sshAccess.$inferSelect;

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
    ways: listAccess(database, machineId).map((access) => {
      const { host, port, username, hostKey, status } = access;
      const method = isTailscaleSsh(database, access) ? 'tailscale_ssh' : access.method;
      const shownKey = readShownHostKey(database, access);
      return {
        host,
        port,
        username,
        method,
        fingerprint: shownKey && fingerprintOf(shownKey),
        previousFingerprint: hostKey && hostKey !== shownKey ? fingerprintOf(hostKey) : null,
        status,
      };
    }),
  };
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
        inArray(machineAddress.scope, ['public', 'tailnet']),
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

/**
 * The host key that the machine showed last. The row keeps the old one after a change, until the owner sends a login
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

/** The one that was used last comes first. */
export const listAccess = (database: Reader, machineId: string): Access[] =>
  database.select().from(sshAccess).where(eq(sshAccess.machineId, machineId)).orderBy(desc(sshAccess.updatedAt)).all();

export const findAccess = (database: Reader, { machineId, host, port, username }: Way): Access | undefined =>
  listAccess(database, machineId).find(
    (access) => access.host === host && access.port === port && access.username === username,
  );

/** Another address or port usually leads to the same SSH server, so a key that is known from there is compared too. */
export const findHostKey = (database: Reader, { machineId, host, port }: Way): string | null => {
  const known = listAccess(database, machineId).filter(({ hostKey }) => hostKey !== null);
  return (known.find((access) => access.host === host && access.port === port) ?? known[0])?.hostKey ?? null;
};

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

export const readAccess = (database: Reader, accessId: string) =>
  database.select().from(sshAccess).where(eq(sshAccess.id, accessId)).get();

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
  database: Pick<Database, 'insert'>,
  { machineId, host, port, username }: Way,
  result: WayResult,
): Access {
  return database
    .insert(sshAccess)
    .values({ machineId, host, port, username, ...result })
    .onConflictDoUpdate({
      target: [sshAccess.machineId, sshAccess.host, sshAccess.port, sshAccess.username],
      set: { ...result, updatedAt: new Date() },
    })
    .returning()
    .get();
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
export const isUsable = ({ method, status }: Access) => method === 'fleet_key' && usableStatuses.includes(status);

/** Whether the user can become root without a password: root, or the admin user on the port that only Fleet opens. */
const needsNoPassword = ({ username, port }: Access, adminUser: string | undefined) =>
  username === rootUser || (username === adminUser && port === fleetSshPort);

/**
 * The best way in with Fleet's key: one that worked the last time before one that did not answer, then over the
 * tailnet, then as the admin user, then the first login. The two in the middle stay open when root and public SSH are
 * closed.
 */
export function findWayIn(database: Reader, machineId: string, adminUser: string | undefined): Access | undefined {
  const rank = (access: Access) =>
    (access.status === 'working' ? 4 : 0) +
    (describeAddress(access.host).scope === 'tailnet' ? 2 : 0) +
    (access.username === adminUser ? 1 : 0);
  return listAccess(database, machineId)
    .filter(isUsable)
    .sort((first, second) => rank(second) - rank(first))[0];
}

/** Whether Fleet can become root on the machine without anything from the owner. */
export function canLogInAlone(database: Reader, machineId: string, adminUser: string | undefined): boolean {
  const wayIn = findWayIn(database, machineId, adminUser);
  return Boolean(wayIn && needsNoPassword(wayIn, adminUser));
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
