import { readDokployPlace } from '../../server/dokploy/dokployAccess';
import {
  noPlaceProblem,
  readSavedKeys,
  saveCheck,
  saveTestedKeys,
  unreadableKeysProblem,
} from '../../server/dokploy/dokployKeys';
import { connectToDokploy, changeDokploy, DokployError } from '../../server/integrations/dokploy';
import { readQueuedDokployKeys } from '../../server/secrets/queuedLogins';
import type { DokployKeys } from '../../shared';
import { StepFailure, succeeded, type Step } from '../jobContext';

const namesOfKeys = { readKey: 'The read-only key', setupKey: 'The key for setups' } as const;

/** Sentences about what is wrong with the keys. Throws when Dokploy gives no usable answer, which says nothing about them. */
async function findKeyProblems(address: string, keys: DokployKeys, signal: AbortSignal): Promise<string[]> {
  const problems: string[] = [];
  const ask = async (
    field: keyof DokployKeys,
    findProblem: (access: { address: string; key: string }) => Promise<string | null>,
  ) => {
    const name = namesOfKeys[field];
    try {
      const problem = await findProblem({ address, key: keys[field] });
      if (problem) problems.push(`${name} ${problem}`);
    } catch (error) {
      if (!(error instanceof DokployError)) throw error;
      if (!error.wasRefused) throw new StepFailure(`${name} could not be tested. ${error.message}`);
      problems.push(`${name} is not accepted by Dokploy. Copy it again, or create a new one`);
    }
  };
  await ask('readKey', async (access) =>
    (await connectToDokploy(access, signal).canChange())
      ? 'can change things in Dokploy. Create another key with "Read-only" access, and enter that'
      : null,
  );
  await ask('setupKey', async (access) => {
    if (!(await connectToDokploy(access, signal).canChange())) {
      return 'has only read access, so it cannot add servers. Create another key with full access, and enter that';
    }
    await changeDokploy(access, signal).listServers();
    return null;
  });
  return problems;
}

/** Tests the keys that came with the job and saves them when both are right, or tests the saved ones. */
export const testDokployKeys: Step = async ({ database, settings, job, signal, log, protectSecret }) => {
  const place = readDokployPlace(settings);
  if (!place) throw new StepFailure(noPlaceProblem);
  const entered = readQueuedDokployKeys(settings, job);
  const before = readSavedKeys(settings);
  const keys = entered ?? before;
  if (!keys) throw new StepFailure(unreadableKeysProblem);
  protectSecret(keys.readKey);
  protectSecret(keys.setupKey);
  const problems = await findKeyProblems(place.address, keys, signal);
  if (problems.length > 0) {
    if (!entered) saveCheck(database, problems);
    throw new StepFailure(problems.join('. '));
  }
  // The owner can have cancelled the job, or removed or replaced the saved keys meanwhile.
  signal.throwIfAborted();
  const now = readSavedKeys(settings);
  if (now?.readKey !== before?.readKey || now?.setupKey !== before?.setupKey) {
    throw new StepFailure('The keys were changed while Fleet tested them. Nothing was saved');
  }
  log('The read-only key can read but not change anything, and the key for setups can add servers');
  const saved = saveTestedKeys(database, settings, { address: place.address, keys, isNew: entered !== null });
  if (!saved.ok) throw new StepFailure(saved.problem);
  return succeeded;
};
