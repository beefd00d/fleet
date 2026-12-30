import { and, eq, inArray } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { publishMachineNames } from '../../server/dns/machineNames';
import { recordEvent } from '../../server/events/events';
import { findStepSkip } from '../../server/jobs/setupPlan';
import { jobStepKeys, type JobStepKey } from '../../shared';
import { skipped, StepFailure, succeeded, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { explainCutOffLockdown, lockDownNewMachine } from '../lockdown/closePublicSsh';
import { checkMachine } from './checkMachine';
import { detectMachine } from './detectMachine';
import { logInFirst } from './login';
import { runRoles } from './runRoles';
import { secureSsh } from './secureSsh';
import { joinTailnet, verifyTailnet } from './tailnet';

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
    // Already here, because the names in DNS need the public addresses.
    await detectMachine(context, wayIn);
    return succeeded;
  },
  dns: publishNames,
  base: runsRoles('base'),
  users: secureSsh,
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
