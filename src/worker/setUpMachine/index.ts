import { and, eq, inArray } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { fleetSshPort, rootUser, setAccessStatus } from '../../server/ssh/access';
import type { JobStepKey } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, succeeded, type JobContext, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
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
    // The roles have turned off root and passwords, so the next step needs the other login.
    if (wayIn.access.username === rootUser) setAccessStatus(context.database, wayIn.access.id, 'refused');
    await proveAdminLogin(context, wayIn, { host: wayIn.access.host, port: fleetSshPort });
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
  lockdown: isSkipped('Fleet cannot close public SSH from here yet. Use install.sh --lockdown'),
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
  end: (transaction, { machineId, status }) => {
    if (status === 'succeeded') return;
    transaction
      .update(machine)
      .set({ lifecycle: 'failed' })
      .where(and(eq(machine.id, machineId ?? ''), eq(machine.lifecycle, 'bootstrapping')))
      .run();
  },
};
