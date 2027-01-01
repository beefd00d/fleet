import type { TrueNasPlan } from '../../shared';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { planPulse, planTailscale } from './planSetup';
import { planLogs } from './sendTrueNasLogs';
import { reachTrueNas } from './reachTrueNas';
import {
  checkTemporaryKey,
  openTrueNasMachine,
  readTrueNasJob,
  saveTrueNasJob,
  toFailure,
  withTemporaryKey,
  type SetupContext,
} from './temporaryAccess';
import { TrueNasError, type TrueNasClient } from './trueNasClient';

/** What a setup would do now. Changes nothing. */
export async function planSetup(context: SetupContext, client: TrueNasClient): Promise<TrueNasPlan> {
  const { database, settings } = context;
  const target = openTrueNasMachine(context);
  const tailscale = await planTailscale(client, settings, target.name);
  const logs = await planLogs(client, database);
  return { tailscale, logs, ...(await planPulse(client, context, target)) };
}

/** The certificate is compared before anything is sent, so without a fingerprint nothing but the greeting of TLS is. */
async function readCertificate(context: SetupContext) {
  const { database, settings, job, signal } = context;
  const { machineId } = openTrueNasMachine(context);
  const { address, port } = readTrueNasJob(database, job.id);
  const access = { address, port, username: '', apiKey: '', fingerprint: null };
  try {
    await reachTrueNas(database, { machineId, access, settings, signal }, () => Promise.resolve());
  } catch (error) {
    if (!(error instanceof TrueNasError) || error.fingerprint === null) throw toFailure(error);
    saveTrueNasJob(database, job.id, { fingerprint: error.fingerprint });
    return;
  }
  throw new StepFailure('TrueNAS showed no certificate');
}

/** Without a user it only reads the certificate, for the owner to compare. */
const lookAtTrueNas: Step = async (context) => {
  const { database, job, log } = context;
  if (!readTrueNasJob(database, job.id).username) {
    await readCertificate(context);
    return succeeded;
  }
  await withTemporaryKey(context, async (client, access) => {
    await checkTemporaryKey(context, client, access);
    saveTrueNasJob(database, job.id, { plan: await planSetup(context, client) });
  });
  log(
    'Looked at the apps, users, keys and log settings of TrueNAS and at the connections of Pulse. Nothing was changed',
  );
  return succeeded;
};

export const lookAtTrueNasJob = { steps: { look_at_truenas: lookAtTrueNas } };
