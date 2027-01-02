import { createHash } from 'node:crypto';
import { findChangeProblem } from '../../server/fixes/findChangeProblem';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { findTailnetAccess } from '../../server/ssh/publicSsh';
import type { ChangePreview, FixTag, MachineChange } from '../../shared';
import { runPlaybook, type Variables } from '../ansible';
import { StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import type { WayIn } from '../setUpMachine/login';
import { readVariables } from '../setUpMachine/variables';
import { writeSshFiles } from '../ssh';

/** The time for the login that has to work after a change, and for the change itself. */
export const undoMinutes = 5;

const undoNote = `If Fleet cannot log in again after the change, the machine undoes it by itself after at most ${undoMinutes} minutes`;
/** `fleet-rollback` puts whole files back. The undo of users and keys puts back only its own lines. */
const lostEditsNote =
  'That undo restores all UFW and SSH settings to what they were before this change. If it runs, any other changes made to them in the meantime are lost';
const roleNotes: Record<FixTag, string[]> = {
  hostname: [],
  time_sync: [],
  sshd: [
    'Open connections stay',
    'The machine undoes the change by itself if Fleet cannot log in again afterwards',
    lostEditsNote,
  ],
  firewall: [undoNote, lostEditsNote],
  tailscale: [
    'A newer version of Tailscale that is waiting is installed too, and interrupts connections for a few seconds',
  ],
  docker: ['If Docker has to restart, its containers restart too'],
  audit: [],
  automatic_updates: [],
};

/** What the job is about, and the login over the tailnet that has to go on working. */
export function openChange(context: JobContext) {
  const { database, job, settings } = context;
  const machineId = job.machineId ?? '';
  const { change, preview } = jobParametersSchema.parse(job.parameters);
  const problem = findChangeProblem(database, machineId, settings);
  const access = findTailnetAccess(database, machineId, settings.FLEET_ADMIN_USER);
  if (problem || !access) throw new StepFailure(problem ?? 'Fleet has no login over Tailscale on this machine');
  if (!change) throw new StepFailure('This job does not say what to change');
  const wayIn: WayIn = { access, files: writeSshFiles(context, access), sudoPassword: null };
  return { change, preview, wayIn };
}

/** The tag that makes the change, and what the role is told. */
export function describeRun(change: MachineChange): { tag: string; variables: Variables } {
  if (change.type === 'role') return { tag: change.tag, variables: {} };
  if (change.type === 'remove_access') {
    return { tag: 'remove_access', variables: { fleet_access_to_remove: change.access } };
  }
  return {
    tag: 'firewall_rules',
    variables: { fleet_firewall_owner_rules: change.add, fleet_firewall_rules_to_remove: change.remove },
  };
}

function listNotes(change: MachineChange): string[] {
  if (change.type === 'role') return roleNotes[change.tag];
  return change.type === 'firewall_rules' ? [undoNote, lostEditsNote] : [undoNote];
}

/** Asks the machine what the change would do. Changes nothing. */
export async function lookAtChange(context: JobContext, wayIn: WayIn, change: MachineChange): Promise<ChangePreview> {
  const { tag, variables } = describeRun(change);
  const { changes, notes: found } = await runPlaybook(context, {
    ...wayIn,
    tags: [tag],
    variables: { ...readVariables(context, wayIn.access), ...variables },
    isPreview: true,
  });
  const notes = [...found, ...(changes.length === 0 ? [] : listNotes(change))];
  const hash = createHash('sha256')
    .update(JSON.stringify([changes, notes]))
    .digest('hex');
  return { changes, notes, hash };
}

const lookAtMachine: Step = async (context) => {
  const { change, wayIn } = openChange(context);
  const preview = await lookAtChange(context, wayIn, change);
  context.database.transaction((transaction) => saveJobParameters(transaction, context.job.id, { preview }));
  return succeeded;
};

export const previewChange = { steps: { preview_change: lookAtMachine } };
