import { and, eq, inArray } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { publishMachineNames } from '../../server/dns/machineNames';
import { recordEvent } from '../../server/events/events';
import { findStepSkip } from '../../server/jobs/setupPlan';
import { findAccess, isTailscaleSsh, rootUser, saveAccess, setAccessStatus } from '../../server/ssh/access';
import { fleetSshPort, jobStepKeys, type JobStepKey } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { explainCutOffLockdown, lockDownNewMachine } from '../lockdown/closePublicSsh';
import { saveFinding } from '../saveFinding';
import { checkMachine } from './checkMachine';
import { detectMachine } from './detectMachine';
import { keepHostKeys, logInFirst, openWayIn, proveAdminLogin } from './login';
import { joinTailnet, verifyTailnet } from './tailnet';
import { readVariables } from './variables';

/** Runs roles of `bootstrap/` by their tags, over the best way in that is known. */
async function runRoles(context: JobContext, ...tags: string[]) {
  const wayIn = openWayIn(context);
  await runPlaybook(context, { ...wayIn, tags, variables: readVariables(context, wayIn.access) });
  return wayIn;
}

const runsRoles =
  (...tags: string[]): Step =>
  async (context) => {
    await runRoles(context, ...tags);
    return succeeded;
  };

/** Not built yet. `findStepSkip` has the reason that the owner sees. */
const isNotBuilt: Step = () => Promise.reject(new StepFailure('Fleet cannot do this step yet'));

const publishNames: Step = async ({ database, settings, job, log, signal }) => {
  const result = await publishMachineNames(database, settings, {
    machineId: job.machineId ?? '',
    actor: 'fleet',
    signal,
  });
  if (result.status === 'skipped') return skipped(result.note);
  result.lines.forEach(log);
  if (result.status === 'failed') throw new StepFailure(result.problem);
  if (result.lines.length === 0) log('The names were right already');
  return succeeded;
};

type SetupStepKey = JobStepKey<'set_up_machine'>;

const work: Record<SetupStepKey, Step> = {
  preflight: async (context) => {
    const wayIn = await logInFirst(context);
    await checkMachine(context, wayIn);
    await keepHostKeys(context, wayIn);
    // Already here, because the names in DNS need the public addresses.
    await detectMachine(context, wayIn);
    return succeeded;
  },
  dns: publishNames,
  base: runsRoles('base'),
  users: async (context) => {
    const wayIn = await runRoles(context, 'user', 'sshd');
    const { id, machineId, host, username, hostKey } = wayIn.access;
    const adminUser = context.settings.FLEET_ADMIN_USER ?? '';
    const adminWay = { machineId, host, port: fleetSshPort, username: adminUser };
    const isTailscale = isTailscaleSsh(context.database, wayIn.access);
    // The roles have turned off root and passwords, and have tested the other login on the machine itself. Remembered
    // before the proof from outside, because nothing else is left when that one is cut off.
    await saveFinding(context, (transaction) => {
      // Tailscale SSH still lets root in, until the login of the admin user is proven.
      if (username === rootUser && !isTailscale) setAccessStatus(transaction, id, 'refused');
      if (findAccess(transaction, adminWay)?.status !== 'working') {
        saveAccess(transaction, adminWay, { method: 'fleet_key', status: 'unreachable', hostKey });
      }
    });
    await proveAdminLogin(context, wayIn, adminWay);
    // From now on Fleet comes with its own key, and does not need the rule in the Tailscale policy.
    if (isTailscale) setAccessStatus(context.database, id, 'untested');
    return succeeded;
  },
  tailscale: joinTailnet,
  verify_tailnet: verifyTailnet,
  firewall: runsRoles('firewall'),
  docker: runsRoles('docker'),
  pulse: isNotBuilt,
  logs: isNotBuilt,
  dokploy: isNotBuilt,
  facts: async (context) => {
    await detectMachine(context, await runRoles(context, 'audit'));
    return succeeded;
  },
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

/** Asks first whether to skip the step, with the same rules as the plan that the owner read. */
const withSkipRule =
  (key: SetupStepKey): Step =>
  async (context) => {
    const { database, settings, job } = context;
    const note = findStepSkip(key, database, settings, job.machineId ?? '');
    return note ? skipped(note) : work[key](context);
  };

const steps = Object.fromEntries(jobStepKeys.set_up_machine.map((key) => [key, withSkipRule(key)])) as Record<
  SetupStepKey,
  Step
>;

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
