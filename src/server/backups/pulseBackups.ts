import { statSync } from 'node:fs';
import { pulseBackupReportSchema, type PulseBackupReason } from '../../shared';
import { describeError, writeLog } from '../log';
import { readStatusFile, requestFileIn, writeRequest } from '../updates/updaterFiles';

const requestName = 'pulse-backup';
/** A backup that was cut off leaves its start behind, and a machine whose service is off leaves the request. */
const longestRunMilliseconds = 30 * 60_000;

/** Null on a machine without Pulse, and with a setup from before these backups. */
export function readPulseBackups(hostDirectory: string | undefined, now = Date.now()) {
  const report = readStatusFile(hostDirectory, 'pulse-backups.json', pulseBackupReportSchema);
  if (!hostDirectory || !report) return null;
  const { runningSince, last, backups } = report;
  const requestedAt = statSync(requestFileIn(hostDirectory, requestName), { throwIfNoEntry: false })?.mtimeMs;
  return {
    backups,
    problem: last && last.result !== 'succeeded' ? last.message : null,
    isRunning: [requestedAt ?? 0, runningSince ? Date.parse(runningSince) : 0].some(
      (startedAt) => now - startedAt < longestRunMilliseconds,
    ),
  };
}

/**
 * The machine makes it, because Pulse has to be stopped and its data holds secrets. False when there is no Pulse. Never throws, because the
 * backup of Fleet before it was made.
 */
export function requestPulseBackup(hostDirectory: string | undefined, reason: PulseBackupReason): boolean {
  if (!hostDirectory || !readPulseBackups(hostDirectory)) return false;
  try {
    writeRequest(hostDirectory, requestName, reason);
    return true;
  } catch (error) {
    writeLog('error', 'The machine could not be asked for a backup of Pulse', { error: describeError(error) });
    return false;
  }
}
