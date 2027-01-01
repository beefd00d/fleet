import { saveAppliedUpdates } from '../../server/updatesOfMachines/automaticUpdates';
import { runPlaybook } from '../ansible';
import type { JobContext } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn } from './login';
import { readVariables } from './variables';

/** The role `automatic_updates` runs with both. */
const updatesTags = ['base', 'automatic_updates'];

/** Runs roles of `bootstrap/` by their tags, over the best way in that is known. */
export async function runRoles(context: JobContext, ...tags: string[]) {
  const wayIn = openWayIn(context);
  const variables = readVariables(context, wayIn.access);
  await runPlaybook(context, { ...wayIn, tags, variables });
  const { fleet_automatic_updates: isOn, fleet_automatic_updates_time: time, fleet_timezone: timezone } = variables;
  if (tags.some((tag) => updatesTags.includes(tag))) {
    const applied = {
      isOn: isOn === true,
      time: typeof time === 'string' && time ? time : null,
      timezone: typeof timezone === 'string' ? timezone : '',
    };
    await saveFinding(context, (transaction) => saveAppliedUpdates(transaction, context.job.machineId ?? '', applied));
  }
  return wayIn;
}
