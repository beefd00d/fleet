import { readPointedSave, type PointedSave } from '../../server/dns/pointedName';
import { jobParametersSchema, saveJobParameters } from '../../server/jobs/jobParameters';
import { normalizeAddress } from '../../server/machines/addressScope';
import { lookAgainIn, skipped, StepFailure, succeededWith, type Step } from '../jobContext';
import { mayLookUpNames } from '../scheduledTasks';
import { askDnsServer, findNameserver, publicDnsServers } from './askDns';

/** Porkbun needs about 3.5 seconds until its nameservers have a change. */
const publishMilliseconds = 5000;
/** After its first right answer a nameserver of Porkbun can give the old one again for almost 3 seconds. */
const settleMilliseconds = 5000;
const pauseMilliseconds = 15_000;
const longestPauseMilliseconds = 60_000;
const longestWaitMinutes = 20;
export const outdatedNote = 'The records have changed since this job set them, or Fleet no longer manages the domain';

/** With two others that have the change, a nameserver that says nothing is not waited for after so many looks. */
const mostSilentLooks = 3;
const fewestAnswering = 2;

interface ServerLook {
  name: string;
  /** What it gives instead of the new addresses. */
  behind: string[];
  /** It gave nothing that is wrong, and did not answer every question. */
  isSilent: boolean;
}

/**
 * Asks the nameservers of the domain once whether they give the new addresses, and public DNS servers once each that
 * answers did so in two looks one after the other. A public one that is asked too early keeps "there is no such name" for half an hour, and gives that to everyone who uses it.
 * The job comes back until all agree. Changes nothing.
 */
export const waitForDns: Step = async ({ database, settings, job, log, signal, startedAt, isLookingAgain }) => {
  const { save, silentLooks = {}, rightSince = {} } = jobParametersSchema.parse(job.parameters);
  const pointed = save && readPointedSave(database, save);
  if (!pointed) throw new StepFailure('This job does not say what to look for');
  if (pointed.isOutdated) return skipped(outdatedNote);
  if (pointed.areNameserversOk === false) {
    return skipped("The domain does not use Porkbun's nameservers, so this change never appears in public DNS");
  }
  if (!mayLookUpNames(settings.NODE_ENV)) return skipped('Only an installed Fleet queries DNS servers');
  const waitedMilliseconds = Date.now() - startedAt.getTime();
  const waitedMinutes = Math.floor(waitedMilliseconds / 60_000);
  const isTooLong = waitedMinutes >= longestWaitMinutes;
  if (pointed.nameservers.length === 0) {
    if (!pointed.isRead && !isTooLong) {
      return lookAgainIn(pauseMilliseconds, 'Fleet has to read the domain first to learn its nameservers');
    }
    return skipped('Fleet found no nameservers for this domain, so it does not know which servers to query');
  }
  // From here on it is a job that looks again, and those share a place among the jobs.
  if (!isLookingAgain) return lookAgainIn(publishMilliseconds, 'Waiting for Porkbun to publish the change');

  let atPorkbun: ServerLook[];
  let atPublic: ServerLook[] | null = null;
  let givenUp: string[];
  let settlingMilliseconds = 0;
  const lookedAt = Date.now();
  try {
    atPorkbun = await lookAtNameservers(pointed, signal);
    const silent = atPorkbun.filter(({ isSilent }) => isSilent);
    const silentTimes = Object.fromEntries(silent.map(({ name }) => [name, (silentLooks[name] ?? 0) + 1]));
    const hasOthers = atPorkbun.length - silent.length >= fewestAnswering;
    givenUp = hasOthers
      ? silent.map(({ name }) => name).filter((name) => (silentTimes[name] ?? 0) >= mostSilentLooks)
      : [];
    const isPublished = atPorkbun.every(({ name, ...look }) => hasChange(look) || givenUp.includes(name));
    const answeredAt = Date.now();
    const since = Object.fromEntries(
      atPorkbun.filter(hasChange).map(({ name }) => [name, rightSince[name] ?? answeredAt]),
    );
    database.transaction(
      (transaction) => saveJobParameters(transaction, job.id, { silentLooks: silentTimes, rightSince: since }),
      { behavior: 'immediate' },
    );
    if (isPublished) settlingMilliseconds = Math.max(...Object.values(since)) + settleMilliseconds - lookedAt;
    if (isPublished && settlingMilliseconds <= 0) {
      // The owner can have changed the name again while the nameservers were asked.
      if (readPointedSave(database, save)?.isOutdated !== false) return skipped(outdatedNote);
      atPublic = await lookAtPublicServers(pointed, signal);
    }
  } catch (error) {
    // The worker stops, or the owner cancelled the job, which it then stays.
    if (signal.aborted) return lookAgainIn(0, 'Fleet checks again when its worker has started');
    throw error;
  }
  const without =
    givenUp.length > 0 ? `. Without ${givenUp.join(' and ')}, which did not respond ${mostSilentLooks} times` : '';
  if (settlingMilliseconds > 0) {
    const note = `Porkbun's nameservers have it. Fleet queries them once more before public DNS${without}`;
    return lookAgainIn(settlingMilliseconds, note);
  }
  if (atPublic?.every(hasChange)) {
    const servers = publicDnsServers.join(', ');
    log(`${servers} give the new addresses of ${pointed.name}${without}`);
    return succeededWith(
      `${servers} agree. Other DNS servers can keep the previous answer for a while longer${without}`,
    );
  }
  const looks = atPublic ?? atPorkbun;
  const differences = looks.flatMap(({ name, behind, isSilent }) => (isSilent ? `${name} does not respond` : behind));
  const stage = atPublic
    ? `Porkbun's nameservers have it; waiting for public DNS${without}`
    : "Waiting for Porkbun's nameservers";
  const note = [stage, ...differences].join('. ');
  log(`After ${waitedMinutes} minutes: ${note}`);
  if (isTooLong) {
    const who = atPublic ? 'Public DNS servers' : "Porkbun's nameservers";
    const reasons = `${differences.join('. ')}${without}`;
    return skipped(`${who} do not agree yet after ${waitedMinutes} minutes. ${reasons}`);
  }
  // As long as it has waited already, which doubles the pause each time.
  const silentPause = Math.min(Math.max(waitedMilliseconds, pauseMilliseconds), longestPauseMilliseconds);
  return lookAgainIn(looks.every(({ isSilent }) => isSilent) ? silentPause : pauseMilliseconds, note);
};

const hasChange = ({ behind, isSilent }: Omit<ServerLook, 'name'>) => behind.length === 0 && !isSilent;

async function lookAtNameservers(pointed: PointedSave, signal: AbortSignal): Promise<ServerLook[]> {
  const servers = await Promise.all(
    pointed.nameservers.map(async (host) => ({ name: host, addresses: await findNameserver(host, signal) })),
  );
  return lookAt(servers, pointed, signal);
}

/**
 * Not about a type that was removed. A public server that still had the old address would forget it by itself, and one that
 * had none would now keep "no address", also when the owner points back a moment later.
 */
const lookAtPublicServers = ({ name, records }: PointedSave, signal: AbortSignal) =>
  lookAt(
    publicDnsServers.map((server) => ({ name: server, addresses: [server] })),
    { name, records: records.filter(({ address }) => address !== null) },
    signal,
  );

const lookAt = (
  servers: { name: string; addresses: string[] }[],
  { name, records }: Pick<PointedSave, 'name' | 'records'>,
  signal: AbortSignal,
): Promise<ServerLook[]> =>
  Promise.all(
    servers.map(async (server) => {
      const answers = await Promise.all(
        records.map(async ({ type, address }) => {
          const found = await Promise.all(server.addresses.map((one) => askDnsServer(one, { name, type }, signal)));
          const given = found.filter((addresses) => addresses !== null);
          const wanted = address === null ? [] : [normalizeAddress(address)];
          const other = given.find(
            (addresses) => addresses.length !== wanted.length || addresses.some((one) => !wanted.includes(one)),
          );
          return {
            behind: other ? [`${server.name} still returns ${other.join(', ') || 'no address'} for ${type}`] : [],
            hasAnswered: given.length > 0,
          };
        }),
      );
      const behind = answers.flatMap((answer) => answer.behind);
      const isSilent = behind.length === 0 && answers.some(({ hasAnswered }) => !hasAnswered);
      return { name: server.name, behind, isSilent };
    }),
  );
