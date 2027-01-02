import { and, eq, inArray } from 'drizzle-orm';
import { listForeignAccess } from '../../server/checks/readChecks';
import { saveResults } from '../../server/checks/saveResults';
import { queueAfterSetup } from '../../server/benchmarks/queueBenchmark';
import { readSubject } from '../../server/checks/subject';
import { machine } from '../../server/database/schema';
import { publishMachineNames } from '../../server/dns/machineNames';
import { oneAtATime } from '../../server/dns/oneAtATime';
import { recordEvent } from '../../server/events/events';
import { findStepSkip } from '../../server/jobs/setupPlan';
import { lifecyclesToSetUp, type JobStepKey, type SetupJobType } from '../../shared';
import { readNewMachine } from '../checks/readNewMachine';
import { skipped, StepFailure, succeeded, succeededWith, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { removeSetupKey } from '../fixes/removeSetupKey';
import { explainCutOffLockdown, lockDownNewMachine } from '../lockdown/closePublicSsh';
import { registerInDokploy } from '../dokploy/registerInDokploy';
import { sendLogs } from '../logServers/sendLogs';
import { connectToPulse } from '../pulse/installPulseAgent';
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

export const publishNames: Step = async ({ database, settings, job, log, signal }) => {
  const result = await oneAtATime(() =>
    publishMachineNames(database, settings, { machineId: job.machineId ?? '', actor: 'fleet', signal }),
  );
  if (result.status === 'skipped') return skipped(result.note);
  result.lines.forEach(log);
  if (result.status === 'failed') throw new StepFailure(result.problem);
  if (result.lines.length === 0) log('The names were already correct');
  return succeeded;
};

export const finishSetup: Step = async (context) => {
  const { database, settings, job, log } = context;
  const keyProblem = await removeSetupKey(context);
  const target = database
    .select()
    .from(machine)
    .where(and(eq(machine.id, job.machineId ?? ''), eq(machine.lifecycle, 'bootstrapping')))
    .get();
  // It was set up before. What somebody changed since then must not become the expected state without the owner.
  if (!target) return keyProblem === null ? succeeded : succeededWith(keyProblem);
  const found = await readNewMachine(context, target);
  database.transaction(
    (transaction) => {
      const [ready] = transaction
        .update(machine)
        .set({ lifecycle: 'active', manageLevel: 'manage' })
        .where(and(eq(machine.id, target.id), eq(machine.lifecycle, 'bootstrapping')))
        .returning()
        .all();
      if (!ready) return;
      if (found) {
        saveResults(transaction, readSubject(transaction, settings, { machine: ready, ...found }), { isSetUp: true });
      }
      const message = 'The setup has finished';
      recordEvent(transaction, { machineId: ready.id, type: 'machine_set_up', message, actor: 'fleet' });
      queueAfterSetup(transaction, ready.id, settings);
    },
    { behavior: 'immediate' },
  );
  if (found) log('Saved the users, keys, rules and ports as the expected state');
  const toReview = listForeignAccess(database, target.id);
  for (const { text, hint } of toReview) log(`To review, not created by Fleet: ${text}${hint ? `. ${hint}` : ''}`);
  const reviewNote =
    toReview.length > 0
      ? 'This machine has users, SSH keys or rights to become root that Fleet did not create. Review them on the Checks tab: keep or remove each'
      : null;
  const notes = [keyProblem, reviewNote].filter((note) => note !== null);
  return notes.length === 0 ? succeeded : succeededWith(notes.join('. '));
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
  logs: sendLogs,
  facts: async (context) => {
    await detectMachine(context, await runRoles(context, 'audit'));
    return succeeded;
  },
  lockdown: lockDownNewMachine,
  dokploy: registerInDokploy,
  pulse: connectToPulse,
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
  optionalSteps: ['dokploy', 'pulse'] satisfies JobStepKey<SetupJobType>[],
  // A machine that is set up already stays active while the job runs again.
  begin: ({ database, job }) => {
    database
      .update(machine)
      .set({ lifecycle: 'bootstrapping' })
      .where(and(eq(machine.id, job.machineId ?? ''), inArray(machine.lifecycle, lifecyclesToSetUp)))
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
