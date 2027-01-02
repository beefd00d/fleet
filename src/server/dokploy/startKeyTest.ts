import type { DokployKeys } from '../../shared';
import type { Database } from '../database/connection';
import { recordEvent } from '../events/events';
import { queueJob, withLogin, type JobStarted } from '../jobs/changeJobs';
import { readDokployPlace } from './dokployAccess';
import {
  isTestingKeys,
  noPlaceProblem,
  readSavedKeys,
  unreadableKeysProblem,
  type DokploySettings,
} from './dokployKeys';

/**
 * Has the worker test the keys, because only the worker can reach Dokploy. New ones are saved by that job, and only when both are
 * right. Without `keys` it tests the saved ones.
 */
export function startKeyTest(
  database: Database,
  settings: DokploySettings,
  { keys, actor }: { keys: DokployKeys | null; actor: string },
): JobStarted {
  if (!readDokployPlace(settings)) return { ok: false, problem: noPlaceProblem };
  if (!settings.FLEET_SECRET_KEY) {
    return {
      ok: false,
      problem: 'Fleet has no key to encrypt secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
    };
  }
  if (!keys && !readSavedKeys(settings)) return { ok: false, problem: unreadableKeysProblem };
  return withLogin(database, settings, keys, (transaction) => {
    // The one that ends last would save its keys over the newer ones.
    if (isTestingKeys(transaction))
      return { ok: false, problem: 'Fleet is already testing Dokploy API keys. Try again when that is finished' };
    recordEvent(transaction, {
      machineId: null,
      type: 'job_started',
      message: keys ? 'Started a test of new Dokploy API keys' : 'Started a test of the saved Dokploy API keys',
      actor,
    });
    return { ok: true, jobId: queueJob(transaction, 'test_dokploy_keys', null, {}) };
  });
}
