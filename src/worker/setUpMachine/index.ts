import { and, eq, inArray } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { publishMachineNames } from '../../server/dns/machineNames';
import { oneAtATime } from '../../server/dns/oneAtATime';
import { recordEvent } from '../../server/events/events';
import { findStepSkip } from '../../server/jobs/setupPlan';
import type { JobStepKey, SetupJobType } from '../../shared';
import { skipped, StepFailure, succeeded, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { explainCutOffLockdown, lockDownNewMachine } from '../lockdown/closePublicSsh';
import { checkMachine } from './checkMachine';
import { detectMachine } from './detectMachine';
import { keepHostKeys, logInFirst } from './login';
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
export const isNotBuilt: Step = () => Promise.reject(new StepFailure('Fleet cannot do this step yet'));

export const publishNames: Step = async ({ database, settings, job, log, signal }) => {
  const result = await oneAtATime(() =>
    publishMachineNames(database, settings, { machineId: job.machineId ?? '', actor: 'fleet', signal }),
  );
  if (result.status === 'skipped') return skipped(result.note);
  result.lines.forEach(log);
  if (result.status === 'failed') throw new StepFailure(result.problem);
  if (result.lines.length === 0) log('The names were right already');
  return succeeded;
};

export const finishSetup: Step = ({ database, job }) => {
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
  users: secureSsh,
  tailscale: joinTailnet(),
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
  finalize: finishSetup,
};

/** Asks first whether to skip the step, with the same rules as the plan that the owner read. */
const withSkipRule =
  (key: JobStepKey<SetupJobType>, step: Step): Step =>
  async (context) => {
    const { database, settings, job } = context;
    const note = findStepSkip(key, database, settings, job.machineId ?? '');
    return note ? skipped(note) : step(context);
  };

/** A job that takes a machine from its first login to `active`. */
export const defineSetup = <Key extends JobStepKey<SetupJobType>>(
  steps: Record<Key, Step>,
): JobDefinition & { steps: Record<Key, Step> } => ({
  steps: Object.fromEntries(
    Object.entries<Step>(steps).map(([key, step]) => [key, withSkipRule(key as Key, step)]),
  ) as Record<Key, Step>,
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
});

export const setUpMachine = defineSetup(work);
