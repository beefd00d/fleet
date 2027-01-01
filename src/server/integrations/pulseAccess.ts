import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pulseAccessSchema, type ChangeResult, type PulseAccess } from '../../shared';
import type { Database } from '../database/connection';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';
import { readSoon } from './integrationHealth';

export const unreadablePulseProblem =
  'The access to Pulse cannot be opened. Enter it again in Settings > Integrations, or run install.sh again';

export type PulseSettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY' | 'FLEET_HOST_DIRECTORY'>;

type SavedAccess =
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'set'; access: PulseAccess; source: 'entered' | 'installer' };

const enteredFileIn = (settings: PulseSettings) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), 'pulse');

const installedFileIn = ({ FLEET_HOST_DIRECTORY: directory }: PulseSettings) =>
  directory && join(directory, 'status', 'pulse.json');

export function isPulseSetUp(settings: PulseSettings): boolean {
  const installed = installedFileIn(settings);
  return existsSync(enteredFileIn(settings)) || Boolean(installed && existsSync(installed));
}

/** What was entered in Fleet, else what the role `tailnet_services` left. Read each time, so that a change works at once. */
export function readPulseAccess(settings: PulseSettings): SavedAccess {
  if (!isPulseSetUp(settings)) return { state: 'missing' };
  const { FLEET_SECRET_KEY: secretKey } = settings;
  const entered = enteredFileIn(settings);
  const isEntered = existsSync(entered);
  if (isEntered && !secretKey) return { state: 'unreadable' };
  try {
    const text = isEntered
      ? readSealedFile(entered, secretKey ?? '')
      : readFileSync(installedFileIn(settings) ?? '', 'utf8');
    return {
      state: 'set',
      access: pulseAccessSchema.parse(JSON.parse(text)),
      source: isEntered ? 'entered' : 'installer',
    };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The access to Pulse cannot be opened', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

/** For the page: everything but the tokens. */
export function describePulseAccess(settings: PulseSettings) {
  const saved = readPulseAccess(settings);
  if (saved.state !== 'set') return { state: saved.state, address: null, agentAddress: null, source: null };
  const { access, source } = saved;
  return { state: saved.state, address: access.address, agentAddress: access.agentAddress, source };
}

/** Saves what the owner entered. The worker then tries it, because the web app itself never contacts Pulse. */
export function savePulseAccess(
  database: Database,
  settings: PulseSettings,
  access: PulseAccess,
  actor: string,
): ChangeResult {
  if (!settings.FLEET_SECRET_KEY) {
    return {
      ok: false,
      problem: 'Fleet has no key to lock secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
    };
  }
  writeSealedFile(enteredFileIn(settings), JSON.stringify(access), settings.FLEET_SECRET_KEY, () =>
    database.transaction((transaction) => {
      recordEvent(transaction, {
        machineId: null,
        type: 'integration_changed',
        message: 'Saved the access to Pulse',
        actor,
      });
      readSoon(transaction, 'pulse', actor);
    }),
  );
  return { ok: true };
}

/** Removes what was entered. What the installer left is used again then. */
export function removePulseAccess(database: Database, settings: PulseSettings, actor: string): ChangeResult {
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: 'Removed the access to Pulse that was entered',
    actor,
  });
  // Last, because it also works on a full disk, where the event does not.
  rmSync(enteredFileIn(settings), { force: true });
  return { ok: true };
}
