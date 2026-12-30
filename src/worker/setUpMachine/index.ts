import { and, eq, inArray } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { findAccess, fleetSshPort, rootUser, saveAccess, setAccessStatus } from '../../server/ssh/access';
import type { JobStepKey } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, succeeded, type JobContext, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { explainCutOffLockdown, lockDownNewMachine } from '../lockdown/closePublicSsh';
import { checkMachine } from './checkMachine';
import { logInFirst, openWayIn, proveAdminLogin } from './login';
import { joinTailnet, verifyTailnet } from './tailnet';
import { readVariables } from './variables';

/** Runs roles of `bootstrap/` by their tags, over the best way in that is known. */
async function runRoles(context: JobContext, ...tags: string[]) {
  const wayIn = openWayIn(context);
  await runPlaybook(context, { ...wayIn, tags, variables: readVariables(context) });
  return wayIn;
}

const runsRoles =
  (...tags: string[]): Step =>
  async (context) => {
    await runRoles(context, ...tags);
    return succeeded;
  };

const isSkipped =
  (note: string): Step =>
  () =>
    Promise.resolve(skipped(note));

const steps: Record<JobStepKey<'set_up_machine'>, Step> = {
  preflight: async (context) => {
    const { access, files, sudoPassword } = await logInFirst(context);
    await checkMachine(context, access, files, sudoPassword);
    return succeeded;
  },
  dns: isSkipped('Fleet has no access to your domain yet, so it created no names'),
  base: runsRoles('base'),
  users: async (context) => {
    const wayIn = await runRoles(context, 'user', 'sshd');
    const { id, machineId, host, username, hostKey } = wayIn.access;
    const adminUser = context.settings.FLEET_ADMIN_USER ?? '';
    const adminWay = { machineId, host, port: fleetSshPort, username: adminUser };
    // The roles have turned off root and passwords, and have tested the other login on the machine itself. Remembered
    // before the proof from outside, because nothing else is left when that one is cut off.
    context.database.transaction((transaction) => {
      if (username === rootUser) setAccessStatus(transaction, id, 'refused');
      if (findAccess(transaction, adminWay)?.status !== 'working') {
        saveAccess(transaction, adminWay, { method: 'fleet_key', status: 'unreachable', hostKey });
      }
    });
    await proveAdminLogin(context, wayIn, adminWay);
    return succeeded;
  },
  tailscale: joinTailnet,
  verify_tailnet: verifyTailnet,
  firewall: runsRoles('firewall'),
  docker: runsRoles('docker'),
  pulse: isSkipped('Pulse is not connected to Fleet yet'),
  logs: isSkipped('There are no log servers yet'),
  dokploy: isSkipped('Dokploy is not connected to Fleet yet'),
  facts: runsRoles('audit'),
  lockdown: lockDownNewMachine,
  finalize: ({ database, job }) => {
    database.transaction((transaction) => {
      const [ready] = transaction
        .update(machine)
        .set({ lifecycle: 'active', manageLevel: 'manage' })
        .where(and(eq(machine.id, job.machineId ?? ''), eq(machine.lifecycle, 'bootstrapping')))
        .returning({ id: machine.id })
        .all();
      if (!ready) return;
      const message = 'The setup has finished';
      recordEvent(transaction, { machineId: ready.id, type: 'machine_set_up', message, actor: 'fleet' });
    });
    return Promise.resolve(succeeded);
  },
};

export const setUpMachine: JobDefinition & { steps: typeof steps } = {
  steps,
  // A machine that is set up already stays active while the job runs again.
  begin: ({ database, job }) => {
    database
      .update(machine)
      .set({ lifecycle: 'bootstrapping' })
      .where(and(eq(machine.id, job.machineId ?? ''), inArray(machine.lifecycle, ['draft', 'failed'])))
      .run();
  },
  end: (transaction, { id, machineId, status }) => {
    if (status === 'succeeded') return;
    explainCutOffLockdown(transaction, id);
    transaction
      .update(machine)
      .set({ lifecycle: 'failed' })
      .where(and(eq(machine.id, machineId ?? ''), eq(machine.lifecycle, 'bootstrapping')))
      .run();
  },
};
