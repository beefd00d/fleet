import { readPointedSave, type PointedSave } from '../../server/dns/pointedName';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { normalizeAddress } from '../../server/machines/addressScope';
import { lookAgainIn, skipped, StepFailure, succeededWith, type Step } from '../jobContext';
import { mayLookUpNames } from '../scheduledTasks';
import { askDnsServer, findNameserver, publicDnsServers } from './askDns';

/** Porkbun needs about 3.5 seconds until its nameservers have a change. */
const publishMilliseconds = 5000;
const pauseMilliseconds = 15_000;
const longestPauseMilliseconds = 60_000;
const longestWaitMinutes = 20;
export const outdatedNote = 'The records are not as this job left them, or Fleet does not manage the domain any more';

interface Look {
  /** What each server that does not agree gives. */
  behind: string[];
  /** Not one of the servers answered. */
  isSilent: boolean;
}

/**
 * Asks the nameservers of the domain once whether they give the new addresses, and public DNS servers once they all do. A
 * public one that is asked too early keeps "there is no such name" for half an hour, and gives that to everyone who uses it.
 * The job comes back until all agree. Changes nothing.
 */
export const waitForDns: Step = async ({ database, settings, job, log, signal, startedAt }) => {
  const { save, notBefore } = jobParametersSchema.parse(job.parameters);
  const pointed = save && readPointedSave(database, save);
  if (!pointed) throw new StepFailure('This job does not say what to look for');
  if (pointed.isOutdated) return skipped(outdatedNote);
  if (pointed.areNameserversOk === false) {
    return skipped('The domain does not use the nameservers of Porkbun, so public DNS never shows this change');
  }
  if (!mayLookUpNames(settings.NODE_ENV)) return skipped('Only an installed Fleet asks DNS servers');
  if (pointed.nameservers.length === 0) {
    return skipped('Fleet has read no nameservers of this domain, so it does not know whom to ask');
  }
  // From here on it is a job that looks again, and those share one place among the jobs.
  if (notBefore === undefined) return lookAgainIn(publishMilliseconds, 'Porkbun publishes the change');

  let atPorkbun: Look;
  let atPublic: Look | null;
  try {
    atPorkbun = await lookAtNameservers(pointed, signal);
    atPublic = atPorkbun.behind.length === 0 ? await lookAtPublicServers(pointed, signal) : null;
  } catch (error) {
    // The worker stops, or the owner cancelled the job, which it then stays.
    if (signal.aborted) return lookAgainIn(0, 'Fleet looks again when its worker has started');
    throw error;
  }
  if (atPublic?.behind.length === 0) {
    const servers = publicDnsServers.join(', ');
    log(`${servers} give the new addresses of ${pointed.name}`);
    return succeededWith(`${servers} agree. Other DNS servers can keep the earlier answer for a while longer`);
  }
  const { behind, isSilent } = atPublic ?? atPorkbun;
  const stage = atPublic
    ? "Porkbun's nameservers have it; waiting for public DNS"
    : "Waiting for Porkbun's nameservers";
  const note = `${stage}. ${behind.join('. ')}`;
  const waitedMilliseconds = Date.now() - startedAt.getTime();
  const waitedMinutes = Math.floor(waitedMilliseconds / 60_000);
  log(`After ${waitedMinutes} minutes: ${note}`);
  if (waitedMinutes >= longestWaitMinutes) {
    const who = atPublic ? 'Public DNS servers' : "Porkbun's nameservers";
    return skipped(`${who} did not agree within ${longestWaitMinutes} minutes. ${behind.join('. ')}`);
  }
  // As long as it has waited already, which doubles the pause each time.
  const silentPause = Math.min(Math.max(waitedMilliseconds, pauseMilliseconds), longestPauseMilliseconds);
  return lookAgainIn(isSilent ? silentPause : pauseMilliseconds, note);
};

async function lookAtNameservers(pointed: PointedSave, signal: AbortSignal): Promise<Look> {
  const servers = await Promise.all(
    pointed.nameservers.map(async (host) => ({ name: host, addresses: await findNameserver(host, signal) })),
  );
  return lookAt(servers, pointed, signal);
}

const lookAtPublicServers = (pointed: PointedSave, signal: AbortSignal) =>
  lookAt(
    publicDnsServers.map((server) => ({ name: server, addresses: [server] })),
    pointed,
    signal,
  );

async function lookAt(
  servers: { name: string; addresses: string[] }[],
  { name, records }: PointedSave,
  signal: AbortSignal,
): Promise<Look> {
  const answers = await Promise.all(
    servers.flatMap((server) =>
      records.map(async ({ type, address }) => {
        const found = await Promise.all(server.addresses.map((one) => askDnsServer(one, { name, type }, signal)));
        const given = found.filter((addresses) => addresses !== null);
        if (given.length === 0) return { difference: `${server.name} does not answer`, isSilent: true };
        const wanted = address === null ? [] : [normalizeAddress(address)];
        const other = given.find(
          (addresses) => addresses.length !== wanted.length || addresses.some((one) => !wanted.includes(one)),
        );
        const difference = other && `${server.name} still gives ${other.join(', ') || 'no address'} for ${type}`;
        return { difference, isSilent: false };
      }),
    ),
  );
  return {
    behind: [...new Set(answers.flatMap(({ difference }) => difference ?? []))],
    isSilent: answers.every(({ isSilent }) => isSilent),
  };
}
