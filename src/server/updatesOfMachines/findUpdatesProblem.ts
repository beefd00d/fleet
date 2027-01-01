import { and, eq, inArray, or } from 'drizzle-orm';
import { findSetupExclusion, isProxmoxNode, isServer } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, role } from '../database/schema';
import { findStartProblem } from '../firewall/findRuleProblem';
import { canLogInAlone, listMachinesWithLogin, type AccessSettings } from '../ssh/access';
import { findSiblingAway, findSiblings, hasRestarted, nameOf } from './siblings';

/** Why Fleet changes nothing about the updates of a machine, or null. Asked again when the job starts. */
export function findUpdatesProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const found = database
    .select({ target: machine, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get();
  if (!found) return 'This machine no longer exists';
  return judgeUpdatesProblem(found, () => canLogInAlone(database, machineId, settings.FLEET_ADMIN_USER));
}

interface JudgedMachine {
  target: Pick<typeof machine.$inferSelect, 'id' | 'isCentral' | 'kind' | 'lifecycle' | 'manageLevel'>;
  mainRoleCode: string | null;
}

function judgeUpdatesProblem({ target, mainRoleCode }: JudgedMachine, canLogIn: () => boolean): string | null {
  if (target.isCentral) return 'Fleet runs on this machine and never changes it. Run the commands on it yourself';
  if (isProxmoxNode(mainRoleCode)) {
    return 'Fleet only shows the updates of a Proxmox node. Install them with the command of Proxmox';
  }
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  if (!isServer(target.kind)) return 'Fleet installs no updates on this kind of machine';
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (target.manageLevel !== 'manage') return 'Fleet only watches this machine, and changes nothing on it';
  if (!canLogIn()) {
    return 'Fleet has no login that works on this machine. Run its setup again from Jobs';
  }
  return null;
}

/** The same for many machines, with one query for all of them. */
export function readUpdatesProblems(
  database: Reader,
  settings: AccessSettings,
): (judged: JudgedMachine) => string | null {
  const withLogin = listMachinesWithLogin(database, settings.FLEET_ADMIN_USER);
  return (judged) => judgeUpdatesProblem(judged, () => withLogin.has(judged.target.id));
}

/** A start must not open SSH, and two machines that can stand in for each other must not be away at the same time. */
export function findRestartProblem(database: Reader, machineId: string, now = new Date()): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const startProblem = target && findStartProblem(database, target);
  if (startProblem) return startProblem;
  const isSibling = findSiblings(database, machineId);
  if (!isSibling) return null;
  const restarting = database
    .select({ name: machine.name })
    .from(job)
    .innerJoin(machine, eq(job.machineId, machine.id))
    // Closing public SSH can restart the machine too.
    .where(
      and(
        or(and(eq(job.type, 'restart_machine'), hasRestarted), eq(job.type, 'lock_down_machine')),
        inArray(job.status, ['queued', 'running']),
        isSibling,
      ),
    )
    .get();
  if (restarting) {
    return `${nameOf(restarting.name)} has the same main role and is restarting, or can restart. Wait until its job has ended`;
  }
  // A look at the machine after it proves that it is back.
  const away = findSiblingAway(database, machineId, now, ['failed', 'cancelled']);
  return away
    ? `${nameOf(away.name)} has the same main role, and its last restart did not end well. Run "Full setup check" first, on its page under Schedules, which shows that it is back`
    : null;
}
