import { readFileSync } from 'node:fs';
import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  compareVersions,
  updateRequestSchema,
  versionSchema,
  type UpdateReport,
  type UpdateRequest,
  type UpdateState,
} from '../../shared';
import type { Database } from '../database/connection';
import { event, job, setting } from '../database/schema';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readKnownReleases } from './releases';
import { readInstalledVersion, readUpdateReport, removeUpdateRequest, writeUpdateRequest } from './updaterFiles';

const requestKey = 'fleet_update';
const updaterReactionMilliseconds = 60_000;
/** Longer than the updater needs with a slow download, an undo included. */
const longestUpdateMilliseconds = 3_600_000;

let currentVersion: string | undefined;

/** The version of the code that runs, which every image has in its `package.json`. */
export const getCurrentVersion = (): string =>
  (currentVersion ??= z
    .object({ version: versionSchema })
    .parse(JSON.parse(readFileSync('package.json', 'utf8'))).version);

/** For the condition of a query: true while Fleet waits for its updater, when no work may start. */
export const isUpdateRunning = sql<number>`exists (select 1 from ${setting}
  where ${setting.key} = ${requestKey} and json_extract(${setting.value}, '$.isRunning') = 1)`;

const readRequest = (database: Pick<Database, 'select' | 'insert'>) =>
  readSavedSetting(database, requestKey, updateRequestSchema);

/** No scheduled task may start then either. */
export const isUpdating = (database: Database) => readRequest(database)?.isRunning ?? false;

export function getUpdateState(database: Database, hostDirectory: string | undefined): UpdateState {
  const installed = readInstalledVersion(hostDirectory);
  const known = readKnownReleases(database);
  const version = getCurrentVersion();
  const canGoBack = installed?.previous && Date.parse(installed.previous.until) > Date.now();
  return {
    currentVersion: version,
    isBuilt: installed?.built ?? false,
    canUpdate: Boolean(installed),
    newerReleases: known?.releases.filter((release) => compareVersions(release.version, version) > 0) ?? [],
    checkedAt: known?.checkedAt ?? null,
    checkProblem: known?.problem ?? null,
    previous: canGoBack ? installed.previous : null,
    request: readRequest(database),
    report: readUpdateReport(hostDirectory),
    isJobRunning: isJobRunning(database),
  };
}

const isJobRunning = (database: Pick<Database, 'select'>) =>
  Boolean(database.select({ id: job.id }).from(job).where(eq(job.status, 'running')).limit(1).get());

export type StartUpdateResult = { started: true } | { started: false; reason: string };

/**
 * Stops new work and asks the updater on the machine for a version: a newer release, or the one from before.
 * The updater makes the backup once Fleet has stopped, so nothing that is saved until then can be lost.
 */
export function startUpdate(
  database: Database,
  hostDirectory: string | undefined,
  { version, actor }: { version: string; actor: string },
): StartUpdateResult {
  const { canUpdate, newerReleases, previous } = getUpdateState(database, hostDirectory);
  if (!hostDirectory || !canUpdate) {
    return { started: false, reason: 'There is no updater on this machine.' };
  }
  const isGoingBack = previous?.version === version;
  if (!isGoingBack && !newerReleases.some((release) => release.version === version)) {
    return { started: false, reason: `${version} is not one of the versions that can be installed.` };
  }

  const request: UpdateRequest = {
    version,
    requestedAt: new Date().toISOString(),
    isRunning: true,
    problem: null,
  };
  // Immediate, so that the worker cannot claim a job between the question and the answer.
  const refusal = database.transaction(
    (transaction) => {
      if (isJobRunning(transaction)) {
        return 'A job is running. Try again when it has finished.';
      }
      if (readRequest(transaction)?.isRunning) {
        return 'An update is running already.';
      }
      writeSavedSetting(transaction, requestKey, request);
      const message = isGoingBack ? `Asked to go back to Fleet ${version}` : `Asked to update to Fleet ${version}`;
      transaction.insert(event).values({ type: 'fleet_update', message, actor }).run();
      return null;
    },
    { behavior: 'immediate' },
  );
  if (refusal) {
    return { started: false, reason: refusal };
  }
  try {
    writeUpdateRequest(hostDirectory, version);
  } catch (error) {
    writeLog('error', 'Could not ask the updater', { error: describeError(error) });
    const problem = 'Fleet could not write the request for the updater.';
    writeSavedSetting(database, requestKey, { ...request, isRunning: false, problem });
    return { started: false, reason: problem };
  }
  return { started: true };
}

/** Lets work start again once the updater has finished or is not there. The worker calls this while it waits. */
export function settleUpdate(database: Database, hostDirectory: string | undefined, now = Date.now()) {
  const request = readRequest(database);
  if (!request?.isRunning) {
    return;
  }
  const requestedAt = Date.parse(request.requestedAt);
  const report = readUpdateReport(hostDirectory);
  // After going back the database is an old one, with a request that an even newer report has answered.
  const answer = report && Date.parse(report.startedAt) >= requestedAt ? report : null;
  let problem: string | null = null;
  if (!answer?.result) {
    const limit = answer ? longestUpdateMilliseconds : updaterReactionMilliseconds;
    if (now - requestedAt < limit) {
      return;
    }
    problem = answer
      ? 'The updater did not finish. Look at its log on the machine: journalctl -u fleet-updater'
      : 'The updater on the machine did not react. Look at: systemctl status fleet-updater.path';
    if (hostDirectory) {
      removeUpdateRequest(hostDirectory);
    }
  }
  database.transaction((transaction) => {
    writeSavedSetting(transaction, requestKey, { ...request, isRunning: false, problem });
    const message = problem ?? describeReport(answer);
    transaction.insert(event).values({ type: 'fleet_update', message, actor: 'fleet' }).run();
  });
}

function describeReport(report: UpdateReport | null): string {
  return report ? `Change to Fleet ${report.version}: ${report.result}. ${report.message}` : '';
}
