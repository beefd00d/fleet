import type { Database } from '../../server/database/connection';
import { readPointedSave } from '../../server/dns/pointedName';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { lookAgainFirst, lookAgainIn, skipped, StepFailure, succeededWith, type Step } from '../jobContext';
import {
  askWebPorts,
  compareSite,
  describeOwnAddress,
  firstErrorStatus,
  isAskable,
  isLoginAnswer,
  isOwnAddress,
  isWildcard,
  sameAnswerNote,
} from './lookAtSite';
import { outdatedNote } from './waitForDns';

const pauseMilliseconds = 30_000;
/** A machine often gets the certificate for a name only after DNS points at it. */
const longestWaitMinutes = 5;

/** `same` is an error that the earlier address gives too. */
type Finding = { state: 'fine' | 'broken' | 'same' | 'unchecked'; text: string };

/** Asks each new address for the site by its name, and again for some minutes while that does not work. Changes nothing. */
export const testSite: Step = async ({ database, job, log, signal, startedAt, isLookingAgain }) => {
  const { save } = jobParametersSchema.parse(job.parameters);
  const pointed = save && readPointedSave(database, save);
  if (!pointed) throw new StepFailure('This job does not say what to test');
  const { name, records, isOutdated } = pointed;
  if (isOutdated) return skipped(outdatedNote);
  if (isWildcard(name)) return skipped(`${name} is a wildcard, so there is no site to test`);
  // A site can take long to answer, and until then this job would keep the place of those that look at DNS.
  if (!isLookingAgain) return lookAgainFirst('Fleet requests the site next');
  let findings: Finding[];
  try {
    findings = await Promise.all(
      records.flatMap(({ address, before }) =>
        address === null
          ? []
          : testAddress(database, name, { address, before, isUndo: save.undoes !== undefined }, signal),
      ),
    );
  } catch (error) {
    // The worker stops, or the owner cancelled the job, which it then stays.
    if (signal.aborted) return lookAgainIn(0, 'Fleet checks again when its worker has started');
    throw error;
  }
  findings.forEach(({ text }) => log(text));
  const all = findings.map(({ text }) => text).join('. ');
  const has = (wanted: Finding['state']) => findings.some(({ state }) => state === wanted);
  // The other address shows that the site should work on this machine.
  const isHalfBroken = has('fine') && has('same') && save.undoes === undefined;
  if (has('broken') || isHalfBroken) {
    if (Date.now() - startedAt.getTime() < longestWaitMinutes * 60_000) return lookAgainIn(pauseMilliseconds, all);
    throw new StepFailure(`The records have been changed, but the site does not work for everyone. ${all}`);
  }
  return has('fine') ? succeededWith(all) : skipped(all);
};

async function testAddress(
  database: Database,
  name: string,
  { address, before, isUndo }: { address: string; before: string | null; isUndo: boolean },
  signal: AbortSignal,
): Promise<Finding> {
  if (isOwnAddress(database, address)) return { state: 'unchecked', text: describeOwnAddress(address) };
  if (!isAskable(address)) {
    return { state: 'unchecked', text: `${address}: not checked, because it is neither public nor on the tailnet` };
  }
  const ports = await askWebPorts(address, signal);
  if (ports.every((answer) => answer === 'no_route')) {
    return { state: 'unchecked', text: `${address}: not checked, because the Fleet host has no route to it` };
  }
  // Asking for the site as well would only take the same time again, and other jobs wait for this one.
  if (!ports.includes('open')) {
    return { state: 'broken', text: `${address} does not respond to requests for ${name}` };
  }
  const { answer, earlier, isFine, isSame, isOther, description } = await compareSite(
    name,
    { address, present: before },
    signal,
  );
  if (!answer) return { state: 'broken', text: description };
  const { certificateProblem, protocol, status } = answer;
  // It can refuse now because the files of the site are missing, or because this machine has the right service at last.
  const isLoginNew = isLoginAnswer(answer) && !(earlier && isLoginAnswer(earlier));
  const hasLostHttps = protocol === 'http' && earlier?.protocol === 'https';
  // One that was wrong before too, such as on a private name, is not what the move broke.
  const isCertificateWorse = certificateProblem !== null && !earlier?.certificateProblem;
  const remarks = [
    ...(isSame ? [sameAnswerNote] : []),
    ...(isOther ? ['This response differs from the one before the change'] : []),
    ...(isLoginNew ? ['It asks for a login or refuses access, so check the site yourself'] : []),
    ...(certificateProblem ? [`Its certificate is not valid (${certificateProblem})`] : []),
    ...(protocol === 'http' ? ['It does not respond over HTTPS'] : []),
  ];
  const text = [description, ...remarks].join('. ');
  // Pointing back can lead to a site that never had more than this.
  if (isCertificateWorse || (!isUndo && (hasLostHttps || (isLoginNew && isOther)))) return { state: 'broken', text };
  if (isSame) return { state: 'same', text };
  if (isLoginNew || (hasLostHttps && status < firstErrorStatus)) return { state: 'unchecked', text };
  return { state: isFine ? 'fine' : 'broken', text };
}
