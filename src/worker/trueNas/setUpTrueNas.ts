import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import { findRoute } from '../../server/home/homeGateway';
import {
  canPulseReadTrueNas,
  doesTrueNasConnectionWork,
  saveTrueNasConnection,
  type TrueNasConnection,
} from '../../server/integrations/pulseSetup';
import { PulseError } from '../../server/integrations/pulse';
import { connectToTailscale, TailscaleError } from '../../server/integrations/tailscale';
import { readTailscaleClient, unreadableClientProblem } from '../../server/integrations/tailscaleAccess';
import { lookUpTailnetAddresses } from '../../server/integrations/tailnetNames';
import { describeError, writeLog } from '../../server/log';
import { noLogServers } from '../../server/logServers/logServers';
import { findOnTailnet, readTailnetSuffix, suggestTailnetAddress } from '../../server/machines/tailnet';
import { hideSecrets } from '../../server/secrets/hideSecrets';
import { cleanText } from '../../server/trueNas/plainText';
import type { TrueNasAccess } from '../../server/trueNas/trueNasAccess';
import {
  findTrueNasLogsProblem,
  findUndecided,
  listTrueNasChanges,
  logSyslogPort,
  noTrueNasLogs,
  pulseKeyName,
  pulseUsername,
  reachesLogServers,
  tailscaleApp,
  type JobStepKey,
  type PulseAccess,
  type TemporaryKeyState,
  type TrueNasPlan,
} from '../../shared';
import { skipped, StepFailure, succeeded, succeededWith, type Step } from '../jobContext';
import type { JobDefinition } from '../jobDefinitions';
import { explainCutOff } from '../lockdown/explainCutOff';
import { findTailnetHost } from '../setUpMachine/tailnet';
import { planSetup } from './lookAtTrueNas';
import {
  appTrain,
  askFor,
  findReadOnlyGroup,
  findTailscaleApp,
  listKeys,
  openPulse,
  planPulse,
  planTailscale,
  readWebPort,
  runningState,
  type PulsePlan,
} from './planSetup';
import { reachTrueNas } from './reachTrueNas';
import { addLogServers, lookForLines, planLogs } from './sendTrueNasLogs';
import {
  checkTemporaryKey,
  idOfKey,
  openAccess,
  openTrueNasMachine,
  protectKey,
  readTrueNasJob,
  saveTrueNasJob,
  toFailure,
  withTemporaryKey,
  type SetupContext,
} from './temporaryAccess';
import { RefusedKeyError, SlowAnswerError, TrueNasError, withTrueNas, type TrueNasClient } from './trueNasClient';

const byHand =
  'Install the app manually as described in the guide and start again, or start again and choose to continue without it';
/** Long enough for the download of the app over a slow line, and no longer than its key. */
const authKeyMinutes = 15;
const installMilliseconds = authKeyMinutes * 60_000;
const askAgainMilliseconds = 2000;
/** The rest of the tailnet hears about a new system a moment later. */
const tailnetTries = 12;
const tailnetPauseMilliseconds = 5000;
const cleanUpMilliseconds = 30_000;
const lateKeyTries = 5;
const lateKeyPauseMilliseconds = 3000;
/** Longer in all than the minute in which TrueNAS counts logins, because it refuses all of them after too many. */
const proofPauses = [0, 3000, 15_000, 45_000];

const isDifferent = 'Something has changed since you approved the changes. Check again';

/** Throws unless the owner has approved each of these changes. */
function requireApproval({ database, job }: SetupContext, now: Partial<TrueNasPlan>) {
  const { plan, withoutTailscale = false } = readTrueNasJob(database, job.id);
  const approved = plan ? listTrueNasChanges(plan, { withoutTailscale }) : [];
  const nothing: TrueNasPlan = {
    tailscale: { action: 'none' },
    user: 'none',
    key: 'none',
    pulse: { action: 'none' },
    unsure: [],
    losingKey: [],
    logs: noTrueNasLogs,
    problems: [],
    notes: [],
  };
  // Without the app on the list there were no logs on it either, also when the app was repaired since then.
  const isWithLogs = !plan || reachesLogServers(plan, { withoutTailscale });
  const planned = { ...nothing, ...now, ...(!isWithLogs && { logs: noTrueNasLogs }) };
  const other = listTrueNasChanges(planned, { withoutTailscale }).find((change) => !approved.includes(change));
  if (other) throw new StepFailure(`${isDifferent}. New: ${other}`);
  // Its text has no ID, and two connections can have the same name.
  if (now.pulse?.action === 'update' && !(plan?.pulse.action === 'update' && plan.pulse.id === now.pulse.id)) {
    throw new StepFailure(isDifferent);
  }
}

const requirePossible = (now: PulsePlan) => {
  if (now.problems.length > 0) throw new StepFailure(now.problems.join('. '));
  const undecided = findUndecided(now);
  if (undecided) throw new StepFailure(`${undecided}. ${isDifferent}`);
};

const checkSystem: Step = async (context) => {
  const { database, job, log } = context;
  await withTemporaryKey(context, async (client, access) => {
    await checkTemporaryKey(context, client, access);
    const now = await planSetup(context, client);
    requirePossible(now);
    const { withoutTailscale } = readTrueNasJob(database, job.id);
    if (now.tailscale.action === 'blocked' && !withoutTailscale) {
      throw new StepFailure(`${now.tailscale.problem}. ${byHand}`);
    }
    requireApproval(context, now);
  });
  log('The temporary key works, and TrueNAS is as it was when you approved the changes');
  return succeeded;
};

async function makeTailscaleKey(context: SetupContext): Promise<string> {
  const { settings, signal, protectSecret, log } = context;
  const saved = readTailscaleClient(settings);
  if (saved.state !== 'set') throw new StepFailure(`${unreadableClientProblem}. ${byHand}`);
  protectSecret(saved.client.clientSecret);
  log('Requesting a one-time key from Tailscale');
  try {
    const { FLEET_TAILSCALE_ADDRESS: address } = settings;
    const key = await (
      await connectToTailscale({ address, client: saved.client, signal })
    ).createServerKey(authKeyMinutes);
    protectSecret(key);
    return key;
  } catch (error) {
    if (!(error instanceof TailscaleError)) throw error;
    throw new StepFailure(`Fleet got no Tailscale key for the app, and installed nothing. ${error.message}. ${byHand}`);
  }
}

const jobsSchema = z.array(
  z.object({
    state: z.string(),
    error: z.string().nullish(),
    progress: z.object({ description: z.string().nullish() }).nullish(),
  }),
);
const longestText = 300;

/** Null when this answer did not come in time, which is no reason to give up on a system that downloads an app. */
async function orNull<Result>(answer: Promise<Result>): Promise<Result | null> {
  try {
    return await answer;
  } catch (error) {
    if (error instanceof SlowAnswerError) return null;
    throw error;
  }
}

/** Waits for a job of TrueNAS, which goes on there when Fleet stops waiting. */
async function waitForTrueNasJob(client: TrueNasClient, id: number, { signal, log }: SetupContext) {
  const end = Date.now() + installMilliseconds;
  let shown = '';
  while (Date.now() < end) {
    const jobs = await orNull(
      askFor(client, 'core.get_jobs', jobsSchema, [[['id', '=', id]], { select: ['state', 'error', 'progress'] }]),
    );
    if (!jobs) continue;
    const [found] = jobs;
    if (found?.state === 'SUCCESS') return;
    if (!found || found.state === 'FAILED' || found.state === 'ABORTED') {
      const reason = cleanText(found?.error ?? 'TrueNAS does not give a reason', longestText);
      throw new StepFailure(`TrueNAS did not install the app: ${reason}. ${byHand}`);
    }
    const now = cleanText(found.progress?.description ?? '', longestText);
    if (now && now !== shown) log(now);
    shown = now;
    await wait(askAgainMilliseconds, undefined, { signal });
  }
  throw new StepFailure(`TrueNAS did not finish installing the app in time, and may still do so. ${byHand}`);
}

/** The app runs only after it joined: until then its own check of its health fails. */
async function waitForTailscaleApp(client: TrueNasClient, { signal }: SetupContext) {
  const end = Date.now() + installMilliseconds;
  let state = '';
  while (Date.now() < end) {
    const found = await orNull(findTailscaleApp(client).then((app) => app?.state ?? 'not there'));
    if (!found) continue;
    state = found;
    if (state === runningState) return;
    if (state === 'CRASHED' || state === 'STOPPED') break;
    await wait(askAgainMilliseconds, undefined, { signal });
  }
  throw new StepFailure(
    `The app "Tailscale" is installed, but it did not join your tailnet (${state}). Check its log in TrueNAS, and delete the app there before you start again. ${byHand}`,
  );
}

const installTailscale: Step = async (context) => {
  const { database, job, settings, log } = context;
  if (readTrueNasJob(database, job.id).withoutTailscale) return skipped('You chose to continue without the app');
  const { name } = openTrueNasMachine(context);
  const wasThere = await withTemporaryKey(context, async (client) => {
    const now = await planTailscale(client, settings, name);
    if (now.action === 'none') return true;
    if (now.action === 'blocked') throw new StepFailure(`${now.problem}. ${byHand}`);
    requireApproval(context, { tailscale: now });
    const authKey = await makeTailscaleKey(context);
    log('TrueNAS installs the app');
    try {
      const trueNasJobId = await askFor(client, 'app.create', z.int(), [
        {
          app_name: tailscaleApp,
          catalog_app: tailscaleApp,
          train: appTrain,
          version: now.version,
          values: {
            TZ: 'Etc/UTC',
            tailscale: { hostname: now.hostname, auth_key: authKey, userspace: false },
            network: { host_network: true },
          },
        },
      ]);
      await waitForTrueNasJob(client, trueNasJobId, context);
      await waitForTailscaleApp(client, context);
    } catch (error) {
      if (!(error instanceof TrueNasError)) throw error;
      throw new StepFailure(
        `${error.message}. TrueNAS may still be installing the app, so check "Apps" there first. ${byHand}`,
      );
    }
    return false;
  });
  const address = await findTailnetAddress(context);
  const start = wasThere ? 'The app was already installed' : 'The app is installed and running';
  return succeededWith(
    address
      ? `${start}. TrueNAS shows the same certificate at its Tailscale address ${address}`
      : `${start}. Fleet did not reach TrueNAS over the tailnet, so check it in Tailscale's list of machines`,
  );
};

/** Its address on the tailnet, saved only after the system there showed the certificate that the owner confirmed. */
async function findTailnetAddress(context: SetupContext): Promise<string | null> {
  const { database, signal, log } = context;
  const { machineId } = openTrueNasMachine(context);
  if (!readTailnetSuffix(database)) return null;
  const { port, access } = await withTemporaryKey(context, async (client, used) => ({
    port: await readWebPort(client),
    access: used,
  }));
  const search = { machineId, lookUp: lookUpTailnetAddresses };
  for (let tries = 0; tries < tailnetTries; tries += 1) {
    if (tries > 0) await wait(tailnetPauseMilliseconds, undefined, { signal });
    const address = await suggestTailnetAddress(database, search);
    if (!address) continue;
    try {
      await withTrueNas({ ...access, address, port }, { signal }, () => Promise.resolve());
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TrueNasError)) throw error;
      log(`${address} is not this TrueNAS system, or Fleet cannot reach it yet`);
      continue;
    }
    await findOnTailnet(database, { ...search, actor: 'fleet' });
    return address;
  }
  return null;
}

const createUser: Step = async (context) => {
  const { log } = context;
  const target = openTrueNasMachine(context);
  return withTemporaryKey(context, async (client) => {
    const now = await planPulse(client, context, target);
    requirePossible(now);
    if (now.pulse.action === 'none')
      return succeededWith('Pulse already reads this system, so it does not need a user');
    if (now.user === 'none') return succeededWith(`The user "${pulseUsername}" already existed`);
    requireApproval(context, { user: now.user });
    const group = await findReadOnlyGroup(client);
    if (group === null) throw new StepFailure('The group of read-only administrators has changed. Check again');
    await client.call('user.create', [
      {
        username: pulseUsername,
        full_name: 'Pulse',
        group,
        group_create: false,
        password_disabled: true,
        smb: false,
        shell: '/usr/sbin/nologin',
      },
    ]);
    log(`Created the user "${pulseUsername}", who has no password and read-only access`);
    return succeeded;
  });
};

const newKeySchema = z.object({ key: z.string().regex(/^\d+-\w+$/) });

/** Deletes every key that a setup made for Pulse, and gives how many. Another user's key with this name stays. */
async function deletePulseKeys(client: TrueNasClient): Promise<number> {
  const keys = await listKeys(client, ['name', '=', pulseKeyName]);
  const own = keys.filter(({ username }) => username === null || username === pulseUsername);
  for (const { id } of own) await client.call('api_key.delete', [id]);
  return own.length;
}

const keyCanBeLeft = `TrueNAS may still have the API key "${pulseKeyName}", of which no copy exists. A new setup replaces it, or delete it in TrueNAS`;

/** After a failure. Works also when the job was cancelled, so that no key is left that nobody has. */
async function takeKeyBack(
  context: SetupContext,
  { access, hasAnswer }: { access: TrueNasAccess; hasAnswer: boolean },
): Promise<string> {
  try {
    const signal = AbortSignal.timeout(cleanUpMilliseconds);
    const count = await withTemporaryKey(
      { ...context, signal },
      async (client) => {
        let deleted = await deletePulseKeys(client);
        // TrueNAS can still be making the key that it was asked for.
        for (let tries = hasAnswer ? 0 : lateKeyTries; deleted === 0 && tries > 0; tries -= 1) {
          await wait(lateKeyPauseMilliseconds, undefined, { signal });
          deleted = await deletePulseKeys(client);
        }
        return deleted;
      },
      access,
    );
    if (count > 0) return `Fleet deleted the API key "${pulseKeyName}" again`;
    return hasAnswer ? `The API key "${pulseKeyName}" is not in TrueNAS` : keyCanBeLeft;
  } catch (error) {
    writeLog('warning', 'The key for Pulse could not be deleted again', {
      jobId: context.job.id,
      error: hideSecrets(describeError(error).split('\n')[0] ?? '', context.secrets),
    });
    return keyCanBeLeft;
  }
}

/** The first place at which Pulse itself can log in. */
async function findPlaceForPulse(
  context: SetupContext,
  pulse: PulseAccess,
  { webPort, ...connection }: Omit<TrueNasConnection, 'host' | 'port'> & { webPort: number },
): Promise<TrueNasConnection> {
  const { database, job, signal, log } = context;
  const { machineId } = openTrueNasMachine(context);
  const { address, port } = readTrueNasJob(database, job.id);
  const onTailnet = findTailnetHost(context);
  const places = [
    ...(onTailnet ? [{ host: onTailnet, port: webPort }] : []),
    // Pulse has no way through a home gateway, and from the central machine the address would be somebody else's.
    ...(findRoute(database, { machineId, host: address }).kind === 'direct' ? [{ host: address, port }] : []),
  ];
  for (const place of places) {
    if (await canPulseReadTrueNas({ access: pulse, signal }, { ...connection, ...place }))
      return { ...connection, ...place };
    log(`Pulse cannot log in to TrueNAS at ${place.host}:${place.port}`);
  }
  throw new StepFailure(
    places.length > 0
      ? 'Pulse cannot reach TrueNAS. Pulse runs on the Fleet host, so check that your tailnet lets the Fleet host reach TrueNAS'
      : 'Fleet does not know an address at which Pulse could reach TrueNAS. At home, TrueNAS has to be on your tailnet first',
  );
}

const connectPulse: Step = async (context) => {
  const { database, settings, job, signal, log } = context;
  const target = openTrueNasMachine(context);
  // Kept here, because Fleet erases its file as soon as the owner cancels, and a new key must not stay in TrueNAS then.
  const access = openAccess(context);
  const pulse = openPulse(settings);
  if ('problem' in pulse) throw new StepFailure(pulse.problem);
  const reached = { isKeyAskedFor: false, hasAnswer: false, isSent: false, isConnected: false };
  try {
    const made = await withTemporaryKey(context, async (client) => {
      const now = await planPulse(client, context, target);
      requirePossible(now);
      if (now.pulse.action === 'none') return null;
      if (now.user !== 'none') throw new StepFailure(`The user "${pulseUsername}" no longer exists. Check again`);
      requireApproval(context, { key: now.key, pulse: now.pulse, unsure: now.unsure, losingKey: now.losingKey });
      const webPort = await readWebPort(client);
      if (now.key === 'replace') await deletePulseKeys(client);
      // Before the answer, which can be lost.
      reached.isKeyAskedFor = true;
      const newKey = { name: pulseKeyName, username: pulseUsername };
      const { key } = await askFor(client, 'api_key.create', newKeySchema, [newKey]).catch((error: unknown) => {
        // TrueNAS has ended with it then, and makes no key later.
        reached.hasAnswer = error instanceof TrueNasError && error.kind === 'answer';
        throw error;
      });
      reached.hasAnswer = true;
      protectKey(context, key);
      return { key, webPort, plan: now.pulse };
    });
    if (!made) return succeededWith('Pulse already reads this system');
    log(`Created the API key "${pulseKeyName}"`);
    const { fingerprint = '' } = readTrueNasJob(database, job.id);
    const { key: apiKey, webPort, plan } = made;
    const { name } = plan;
    const connection = await findPlaceForPulse(context, pulse, {
      name,
      username: pulseUsername,
      apiKey,
      fingerprint,
      webPort,
    });
    const asking = { access: pulse, signal };
    reached.isSent = true;
    const id = await saveTrueNasConnection(asking, connection, plan.action === 'update' ? plan.id : null);
    reached.isConnected = true;
    if (!(await doesTrueNasConnectionWork(asking, id))) {
      throw new StepFailure('Pulse saved the connection, but cannot log in with it');
    }
    return succeededWith(`Pulse logs in at ${connection.host}:${connection.port}, and Fleet did not keep the key`);
  } catch (error) {
    // Pulse has the key and could log in with it, so it is not one that nobody has.
    if (!reached.isKeyAskedFor || (reached.isConnected && signal.aborted)) throw error;
    const keyLeft = await takeKeyBack(context, { access, hasAnswer: reached.hasAnswer });
    const left = reached.isSent
      ? `${keyLeft}. Pulse may have the connection without a working key, which a new setup corrects`
      : keyLeft;
    if (error instanceof StepFailure || error instanceof PulseError) {
      throw new StepFailure(`${error.message}. ${left}`);
    }
    log(left);
    throw error;
  }
};

const sendLogs: Step = async (context) => {
  const { database, job, log } = context;
  const { plan: approved, withoutTailscale = false } = readTrueNasJob(database, job.id);
  if (approved && !reachesLogServers(approved, { withoutTailscale })) {
    return skipped(findTrueNasLogsProblem(approved, { withoutTailscale }) ?? noLogServers);
  }
  const { servers, problem } = await withTemporaryKey(context, async (client) => {
    const now = await planLogs(client, database);
    requireApproval(context, { logs: now });
    await addLogServers(client, now);
    return now;
  });
  if (servers.length === 0) return skipped(problem ?? noLogServers);
  const names = servers.map(({ name }) => name);
  log(`TrueNAS sends its logs to ${names.join(' and ')}. Waiting until a line arrives`);
  const { silent, unknown } = await lookForLines(context, servers);
  const isProven = silent.length === 0 && unknown.length === 0;
  const sentences = [
    isProven
      ? `A line from TrueNAS arrived on ${names.join(' and ')}`
      : `TrueNAS is set to send its logs to ${names.join(' and ')}`,
    ...(silent.length > 0
      ? [
          `Nothing arrived on ${silent.join(' and ')} yet. Your Tailscale policy must let tag:server reach tag:server on port ${logSyslogPort}`,
        ]
      : []),
    ...unknown,
    ...(problem ? [problem] : []),
  ];
  return succeededWith(sentences.join('. '));
};

/**
 * Whether TrueNAS refuses a new login because of the key. An open connection goes on working after its key was deleted,
 * and an answer about anything else, such as a second factor, proves nothing.
 */
async function isKeyDead(context: SetupContext, access: TrueNasAccess): Promise<boolean> {
  const { database, settings, signal, secrets, log } = context;
  const { machineId } = openTrueNasMachine(context);
  let problem: unknown;
  for (const pause of proofPauses) {
    await wait(pause, undefined, { signal });
    try {
      await reachTrueNas(database, { machineId, access, settings, signal, secrets }, () => Promise.resolve());
      problem = undefined;
      log('The temporary key still works');
    } catch (error) {
      if (error instanceof RefusedKeyError) return true;
      if (!(error instanceof TrueNasError)) throw error;
      problem = error;
      log(error.message);
    }
  }
  if (problem) throw toFailure(problem);
  return false;
}

/** `deleting` when nobody knows, and null when TrueNAS says that it did not and still lists the key. */
async function askToDelete(client: TrueNasClient, id: number, log: SetupContext['log']) {
  try {
    await client.call('api_key.delete', [id]);
    return 'deleted';
  } catch (error) {
    if (!(error instanceof TrueNasError)) throw error;
    log(error.message);
    if (error.kind !== 'answer') return 'deleting';
    // Somebody can have deleted it in the same moment, which TrueNAS answers with an error too.
    return (await listKeys(client, ['id', '=', id])).length === 0 ? 'deleted' : null;
  }
}

const deleteTemporaryKey: Step = async (context) => {
  const { database, job, log } = context;
  const access = openAccess(context);
  const save = (temporaryKey: TemporaryKeyState) => saveTrueNasJob(database, job.id, { temporaryKey });
  const outcome = await withTemporaryKey(context, async (client) => {
    save('deleting');
    const result = await askToDelete(client, idOfKey(access.apiKey), log);
    save(result ?? 'exists');
    return result;
  });
  if (!(await isKeyDead(context, access))) {
    save('exists');
    throw new StepFailure('The temporary key still works, so TrueNAS did not delete it');
  }
  if (outcome === null) {
    save('refused');
    throw new StepFailure('TrueNAS now refuses the temporary key, but did not delete it');
  }
  save('dead');
  return succeededWith('The key is deleted, and TrueNAS refused a new login with it');
};

export const setUpTrueNasJob: JobDefinition & { steps: Record<JobStepKey<'set_up_truenas'>, Step> } = {
  steps: {
    truenas_check: checkSystem,
    truenas_tailscale: installTailscale,
    truenas_user: createUser,
    truenas_pulse: connectPulse,
    truenas_logs: sendLogs,
    truenas_temporary_key: deleteTemporaryKey,
  },
  end: (transaction, { id: jobId }) => {
    explainCutOff(transaction, {
      jobId,
      key: 'truenas_logs',
      text: 'If TrueNAS was changed already, "System > Advanced Settings" there shows the log servers under "Syslog". A new setup continues from there\n',
    });
    explainCutOff(transaction, {
      jobId,
      key: 'truenas_tailscale',
      text: 'TrueNAS may still be installing the app "Tailscale". Check "Apps" in TrueNAS before you start again\n',
    });
    explainCutOff(transaction, {
      jobId,
      key: 'truenas_pulse',
      text: `If TrueNAS has the API key "${pulseKeyName}" and Pulse does not read this system, no copy of that key exists. A new setup replaces it, or delete it in TrueNAS\n`,
    });
  },
};
