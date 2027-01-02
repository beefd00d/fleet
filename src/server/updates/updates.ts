import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import {
  compareVersions,
  diskFullProblem,
  updateRequestSchema,
  versionSchema,
  type ChangeResult,
  type UpdateReport,
  type UpdateRequest,
  type UpdateState,
} from '../../shared';
import type { Database } from '../database/connection';
import { setting } from '../database/schema';
import { isDiskFull } from '../disk';
import { recordEvent } from '../events/events';
import { formatMoment } from '../formatMoment';
import { isJobRunning } from '../jobs/runningJobs';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readKnownReleases, withoutSetupLine } from './releases';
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

/** Also true for a change that was started on the machine itself, which leaves no request. No work may start then. */
export function isUpdating(database: Pick<Database, 'select' | 'insert'>, hostDirectory: string | undefined): boolean {
  const report = readUpdateReport(hostDirectory);
  const isReportOpen = report?.result === null && Date.now() - Date.parse(report.startedAt) < longestUpdateMilliseconds;
  return isReportOpen || (readRequest(database)?.isRunning ?? false);
}

export function getUpdateState(database: Database, hostDirectory: string | undefined): UpdateState {
  const installed = readInstalledVersion(hostDirectory);
  const known = readKnownReleases(database);
  const version = getCurrentVersion();
  const previous = installed?.previous;
  return {
    currentVersion: version,
    isBuilt: installed?.built ?? false,
    isMachineSetupCurrent: Boolean(installed?.setupVersion && compareVersions(installed.setupVersion, version) >= 0),
    canUpdate: Boolean(installed),
    newerReleases:
      known?.releases
        .filter((release) => compareVersions(release.version, version) > 0)
        .map((release) => ({
          ...release,
          notes: withoutSetupLine(release.notes),
          publishedAt: formatMoment(new Date(release.publishedAt)),
        })) ?? [],
    checkedAt: known ? formatMoment(new Date(known.checkedAt)) : null,
    checkProblem: known?.problem ?? null,
    previous:
      previous && Date.parse(previous.until) > Date.now()
        ? { version: previous.version, until: formatMoment(new Date(previous.until)) }
        : null,
    request: readRequest(database),
    report: readUpdateReport(hostDirectory),
    isJobRunning: isJobRunning(database),
  };
}

/**
 * Stops new work and asks the updater on the machine for a version: a newer release, or the one from before.
 * The updater makes the backup once Fleet has stopped, so nothing that is saved until then can be lost.
 */
export function startUpdate(
  database: Database,
  hostDirectory: string | undefined,
  { version, actor }: { version: string; actor: string },
): ChangeResult {
  const { canUpdate, newerReleases, previous } = getUpdateState(database, hostDirectory);
  if (!hostDirectory || !canUpdate) {
    return { ok: false, problem: 'There is no updater on this machine.' };
  }
  const isGoingBack = previous?.version === version;
  if (!isGoingBack && !newerReleases.some((release) => release.version === version)) {
    return { ok: false, problem: `${version} is not one of the versions that can be installed.` };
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
      if (isUpdating(transaction, hostDirectory)) {
        return 'An update is already running.';
      }
      writeSavedSetting(transaction, requestKey, request);
      const message = isGoingBack
        ? `Requested a return to Fleet ${version}`
        : `Requested an update to Fleet ${version}`;
      recordEvent(transaction, { machineId: null, type: 'fleet_update', message, actor });
      return null;
    },
    { behavior: 'immediate' },
  );
  if (refusal) {
    return { ok: false, problem: refusal };
  }
  try {
    writeUpdateRequest(hostDirectory, version);
  } catch (error) {
    writeLog('error', 'The updater could not be contacted', { error: describeError(error) });
    const problem = isDiskFull(error) ? diskFullProblem : 'Fleet could not write the request for the updater.';
    writeSavedSetting(database, requestKey, { ...request, isRunning: false, problem });
    return { ok: false, problem };
  }
  return { ok: true };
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
    // The updater's own start, because going back brings a request from days ago with it.
    if (now - (answer ? Date.parse(answer.startedAt) : requestedAt) < limit) {
      return;
    }
    problem = answer
      ? 'The updater did not finish. Check its log on the Fleet host: journalctl -u fleet-updater'
      : 'The updater on the Fleet host did not react. Check: systemctl status fleet-updater.path';
    if (hostDirectory) {
      removeUpdateRequest(hostDirectory);
    }
  }
  database.transaction((transaction) => {
    writeSavedSetting(transaction, requestKey, { ...request, isRunning: false, problem });
    const message = problem ?? describeReport(answer);
    recordEvent(transaction, { machineId: null, type: 'fleet_update', message, actor: 'fleet' });
  });
}

function describeReport(report: UpdateReport | null): string {
  return report ? `Change to Fleet ${report.version}: ${report.result}. ${report.message}` : '';
}
