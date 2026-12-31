import { existsSync } from 'node:fs';
import { pulseBackupReportSchema, type PulseBackupReason } from '../../shared';
import { readStatusFile, requestFileIn, writeRequest } from '../updates/updaterFiles';

const requestName = 'pulse-backup';
/** A backup that was cut off leaves its start behind until the machine has put it in order. */
const longestRunMilliseconds = 30 * 60_000;

/** Null on a machine without Pulse, and with a setup from before these backups. */
export function readPulseBackups(hostDirectory: string | undefined, now = Date.now()) {
  const report = readStatusFile(hostDirectory, 'pulse-backups.json', pulseBackupReportSchema);
  if (!hostDirectory || !report) return null;
  const { runningSince, last, backups } = report;
  return {
    backups,
    problem: last && last.result !== 'succeeded' ? last.message : null,
    isRunning:
      existsSync(requestFileIn(hostDirectory, requestName)) ||
      (runningSince !== null && now - Date.parse(runningSince) < longestRunMilliseconds),
  };
}

/** The machine makes it, because Pulse has to be stopped and its data holds secrets. False when there is no Pulse. */
export function requestPulseBackup(hostDirectory: string | undefined, reason: PulseBackupReason): boolean {
  if (!hostDirectory || !readPulseBackups(hostDirectory)) return false;
  writeRequest(hostDirectory, requestName, reason);
  return true;
}
