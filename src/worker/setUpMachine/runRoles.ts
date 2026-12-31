import { runPlaybook } from '../ansible';
import type { JobContext } from '../jobContext';
import { openWayIn } from './login';
import { readVariables } from './variables';

/** Runs roles of `bootstrap/` by their tags, over the best way in that is known. */
export async function runRoles(context: JobContext, ...tags: string[]) {
  const wayIn = openWayIn(context);
  await runPlaybook(context, { ...wayIn, tags, variables: readVariables(context, wayIn.access) });
  return wayIn;
}
