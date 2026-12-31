import { readPointedSave, type PointedSave } from '../../server/dns/pointedName';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { normalizeAddress } from '../../server/machines/addressScope';
import { lookAgainIn, skipped, StepFailure, succeededWith, type Step } from '../jobContext';
import { mayLookUpNames } from '../scheduledTasks';
import { askPublicDns, publicDnsServers } from './askPublicDns';

const pauseMilliseconds = 15_000;
const longestWaitMinutes = 20;
export const outdatedNote = 'The records are not as this job left them, or Fleet does not manage the domain any more';

/** Asks public DNS servers once whether they give the new addresses. The job comes back until they do. Changes nothing. */
export const waitForDns: Step = async ({ database, settings, job, log, signal, startedAt }) => {
  const { save } = jobParametersSchema.parse(job.parameters);
  const pointed = save && readPointedSave(database, save);
  if (!pointed) throw new StepFailure('This job does not say what to look for');
  if (pointed.isOutdated) return skipped(outdatedNote);
  if (pointed.areNameserversOk === false) {
    return skipped('The domain does not use the nameservers of Porkbun, so public DNS never shows this change');
  }
  if (!mayLookUpNames(settings.NODE_ENV)) return skipped('Only an installed Fleet asks public DNS servers');
  let behind: string[];
  try {
    const answers = await Promise.all(publicDnsServers.map((server) => findDifference(server, pointed, signal)));
    behind = answers.filter((answer) => answer !== null);
  } catch (error) {
    // The worker stops, or the owner cancelled the job, which it then stays.
    if (signal.aborted) return lookAgainIn(0, 'Fleet looks again when its worker has started');
    throw error;
  }
  const servers = publicDnsServers.join(', ');
  if (behind.length === 0) {
    log(`${servers} give the new addresses of ${pointed.name}`);
    return succeededWith(`${servers} agree. Other DNS servers can keep the earlier answer for a while longer`);
  }
  const waitedMinutes = Math.floor((Date.now() - startedAt.getTime()) / 60_000);
  log(`After ${waitedMinutes} minutes: ${behind.join('. ')}`);
  return waitedMinutes >= longestWaitMinutes
    ? skipped(`Public DNS servers did not agree within ${longestWaitMinutes} minutes. ${behind.join('. ')}`)
    : lookAgainIn(pauseMilliseconds, behind.join('. '));
};

/** How the answer of one server differs from what was saved, or null. */
async function findDifference(server: string, { name, records }: PointedSave, signal: AbortSignal) {
  const answers = await Promise.all(
    records.map(async ({ type, address }) => {
      const found = await askPublicDns(server, { name, type }, signal);
      if (found === null) return `${server} does not answer`;
      const wanted = address === null ? [] : [normalizeAddress(address)];
      const isSame = found.length === wanted.length && found.every((one) => wanted.includes(one));
      return isSame ? null : `${server} still gives ${found.join(', ') || 'no address'} for ${type}`;
    }),
  );
  return answers.find((answer) => answer !== null) ?? null;
}
