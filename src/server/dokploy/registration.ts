import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { findSetupExclusion, idSchema, isProxmoxNode } from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine, machineAddress, role } from '../database/schema';
import type { AccessSettings } from '../integrations/sealedAccess';
import { readOptionalStepProblem } from '../jobs/jobParameters';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { describeKeys, unreadableKeysProblem } from './dokployKeys';
import { notConnectedNote } from './findDokploySkip';

// Which server of Dokploy each machine is, as the last job that prepared it found or made it. A cache: Dokploy has the truth, and the
// job asks it again each time. Kept because `web` cannot ask Dokploy, and because a server is found by its ID after its address changed.

const registrationsKey = 'dokploy_servers';
const registrationSchema = z.object({
  serverId: z.string(),
  address: z.string(),
  /** The type and the fingerprint of the key that Dokploy logs in with, so that a check knows who put it there. */
  loginKey: z.string(),
});
export type Registration = z.infer<typeof registrationSchema>;
const registrationsSchema = z.record(idSchema, registrationSchema);

const readRegistrations = (database: Reader) => readSavedSetting(database, registrationsKey, registrationsSchema) ?? {};

export const readRegistration = (database: Reader, machineId: string): Registration | null =>
  readRegistrations(database)[machineId] ?? null;

export const saveRegistration = (database: Database, machineId: string, registration: Registration) =>
  database.transaction(
    (transaction) => {
      const present = new Set(
        transaction
          .select({ id: machine.id })
          .from(machine)
          .all()
          .map(({ id }) => id),
      );
      const others = Object.entries(readRegistrations(transaction)).filter(
        // One server is one machine. An entry of a machine that is gone says nothing any more.
        ([id, { serverId }]) => present.has(id) && serverId !== registration.serverId,
      );
      writeSavedSetting(transaction, registrationsKey, { ...Object.fromEntries(others), [machineId]: registration });
    },
    { behavior: 'immediate' },
  );

/** The IPv4 address on the tailnet, which is the one that Dokploy uses. Names do not resolve in its container. */
export const findTailnetAddress = (database: Reader, machineId: string): string | null =>
  database
    .select({ address: machineAddress.address })
    .from(machineAddress)
    .where(
      and(
        eq(machineAddress.machineId, machineId),
        eq(machineAddress.scope, 'tailnet'),
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .orderBy(asc(machineAddress.address))
    .get()?.address ?? null;

export const offTailnetNote =
  'This machine is not on the tailnet, and Dokploy reaches machines only there. A machine behind a home gateway needs Tailscale of its own for it';

const findTarget = (database: Reader, machineId: string) =>
  database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();

/** Why a machine never becomes a server of Dokploy, or null. */
export function findDokployExclusion(database: Reader, machineId: string): string | null {
  const found = findTarget(database, machineId);
  if (!found) return 'This machine no longer exists';
  const { target, mainRoleCode } = found;
  if (target.isCentral) return 'Dokploy runs on this machine and uses it without a registration';
  if (isProxmoxNode(mainRoleCode)) return 'Dokploy is not used on a Proxmox node. Nothing but its guests runs there';
  return findSetupExclusion(target.kind, mainRoleCode);
}

/** Why Fleet cannot prepare a machine for Dokploy with a job of its own, or null. */
export function findRegistrationProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const exclusion = findDokployExclusion(database, machineId);
  if (exclusion) return exclusion;
  const target = findTarget(database, machineId)?.target;
  if (target?.lifecycle !== 'active' || target.manageLevel !== 'manage') {
    return 'Set the machine up first. The setup also prepares it for Dokploy';
  }
  const state = describeKeys(settings);
  if (state === 'missing') return notConnectedNote;
  if (state === 'unreadable') return unreadableKeysProblem;
  return findTailnetAddress(database, machineId) ? null : offTailnetNote;
}

/** What the page of a machine says about Dokploy, or null for one that Dokploy never uses. */
export function readDokployOfMachine(database: Reader, machineId: string, settings: AccessSettings) {
  if (findDokployExclusion(database, machineId) || findTarget(database, machineId)?.target.lifecycle !== 'active') {
    return null;
  }
  const registration = readRegistration(database, machineId);
  const address = findTailnetAddress(database, machineId);
  const setup = readOptionalStepProblem(database, machineId, { stepKey: 'dokploy', ownType: 'register_in_dokploy' });
  return {
    registeredAt: registration?.address ?? null,
    /** The address that the machine has now, when Dokploy still has another one. */
    newAddress: registration && address !== null && registration.address !== address ? address : null,
    problem: findRegistrationProblem(database, machineId, settings),
    /** Why the last setup went on without it. Null without keys, because the owner does not use Dokploy then. */
    setupProblem: describeKeys(settings) === 'missing' ? null : (setup?.problem ?? null),
  };
}
