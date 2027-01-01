import { createHmac } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  tailscaleCheckSchema,
  tailscaleClientSchema,
  type ChangeResult,
  type TailscaleCheck,
  type TailscaleClient,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { recordEvent } from '../events/events';
import { describeError, writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';
import { readSoon } from './integrationHealth';
import { connectToTailscale, TailscaleError } from './tailscale';

const checkKey = 'tailscale_check';
export const unreadableClientProblem =
  'The Tailscale OAuth client cannot be decrypted. Enter it again in Settings > Integrations';

export type TailscaleSettings = Pick<
  WorkerSettings,
  | 'FLEET_DATA_DIRECTORY'
  | 'FLEET_SECRET_KEY'
  | 'FLEET_TAILSCALE_ADDRESS'
  | 'FLEET_TAILSCALE_CLIENT_ID'
  | 'FLEET_TAILSCALE_CLIENT_SECRET'
>;

type SavedClient =
  | { state: 'missing' }
  | { state: 'unreadable' }
  | { state: 'set'; client: TailscaleClient; source: 'entered' | 'installer' };

const clientFileIn = (settings: TailscaleSettings) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), 'tailscale');

export const isTailscaleSetUp = (settings: TailscaleSettings): boolean =>
  existsSync(clientFileIn(settings)) ||
  Boolean(settings.FLEET_TAILSCALE_CLIENT_ID && settings.FLEET_TAILSCALE_CLIENT_SECRET);

/**
 * What was entered in Fleet, else what the installer was told. Read from the file each time, so that a new client also
 * works in the worker at once.
 */
export function readTailscaleClient(settings: TailscaleSettings): SavedClient {
  const { FLEET_TAILSCALE_CLIENT_ID: clientId, FLEET_TAILSCALE_CLIENT_SECRET: clientSecret } = settings;
  const file = clientFileIn(settings);
  if (!existsSync(file)) {
    return clientId && clientSecret
      ? { state: 'set', client: { clientId, clientSecret }, source: 'installer' }
      : { state: 'missing' };
  }
  if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
  try {
    const client = tailscaleClientSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
    return { state: 'set', client, source: 'entered' };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The Tailscale OAuth client cannot be decrypted', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

/** A result is only about the ID and secret that were tested. The installer can bring other ones at any time. */
const markOf = ({ clientId, clientSecret }: TailscaleClient) =>
  createHmac('sha256', clientSecret).update(clientId).digest('hex');

function readCheck(database: Reader, client: TailscaleClient): TailscaleCheck | null {
  const check = readSavedSetting(database, checkKey, tailscaleCheckSchema);
  return check?.client === markOf(client) ? check : null;
}

/** For the page: everything but the secret. */
export function readTailscaleAccess(database: Reader, settings: TailscaleSettings) {
  const saved = readTailscaleClient(settings);
  if (saved.state !== 'set') return { state: saved.state, clientId: null, source: null, check: null };
  const { state, client, source } = saved;
  const check = readCheck(database, client);
  return {
    state,
    // The installer's settings can have the secret in the wrong place.
    clientId: tailscaleClientSchema.shape.clientId.safeParse(client.clientId).data ?? null,
    source,
    check: check && { checkedAt: check.checkedAt, problems: check.problems, notes: check.notes },
  };
}

/** Whether the client is there and the last test found nothing wrong. */
export function isTailscaleReady(database: Reader, settings: TailscaleSettings): boolean {
  const saved = readTailscaleClient(settings);
  return saved.state === 'set' && readCheck(database, saved.client)?.problems.length === 0;
}

/** Asks Tailscale whether new machines can join with this client. Throws when the client itself is not accepted. */
async function checkClient(client: TailscaleClient, settings: TailscaleSettings): Promise<TailscaleCheck> {
  const tailscale = await connectToTailscale({ address: settings.FLEET_TAILSCALE_ADDRESS, client });
  const problems: string[] = [];
  const notes: (string | null)[] = [];
  try {
    notes.push(await tailscale.tryServerKey());
  } catch (error) {
    if (!(error instanceof TailscaleError) || !error.wasRefused) throw error;
    problems.push(error.message);
  }
  notes.push(await tailscale.findDevicesProblem());
  return {
    client: markOf(client),
    checkedAt: new Date().toISOString(),
    problems,
    notes: notes.filter((note) => note !== null),
  };
}

/** Saves the client when Tailscale accepts it. What else is wrong is shown and does not keep it from being saved. */
export async function saveTailscaleClient(
  database: Database,
  settings: TailscaleSettings,
  client: TailscaleClient,
  actor: string,
): Promise<ChangeResult> {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) {
    return {
      ok: false,
      problem: 'Fleet has no key to encrypt secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
    };
  }
  try {
    const check = await checkClient(client, settings);
    writeSealedFile(clientFileIn(settings), JSON.stringify(client), secretKey, () =>
      database.transaction((transaction) => {
        writeSavedSetting(transaction, checkKey, check);
        recordEvent(transaction, {
          machineId: null,
          type: 'integration_changed',
          message: 'Saved the Tailscale OAuth client',
          actor,
        });
        readSoon(transaction, 'tailscale', actor);
      }),
    );
    return { ok: true };
  } catch (error) {
    return describeTailscaleFailure(error);
  }
}

/** Tests the client that is in use again. */
export async function testTailscaleClient(
  database: Database,
  settings: TailscaleSettings,
): Promise<ChangeResult<{ hasProblems: boolean }>> {
  const saved = readTailscaleClient(settings);
  if (saved.state !== 'set') return { ok: false, problem: 'Enter the Tailscale OAuth client first' };
  let check: TailscaleCheck;
  try {
    check = await checkClient(saved.client, settings);
  } catch (error) {
    // Tailscale being away or busy says nothing about the client, so the earlier result stays.
    if (!(error instanceof TailscaleError) || !error.wasRefused) return describeTailscaleFailure(error);
    check = {
      client: markOf(saved.client),
      checkedAt: new Date().toISOString(),
      problems: [error.message],
      notes: [],
    };
  }
  writeSavedSetting(database, checkKey, check);
  return { ok: true, hasProblems: check.problems.length > 0 };
}

export function describeTailscaleFailure(error: unknown): { ok: false; problem: string } {
  if (!(error instanceof TailscaleError)) throw error;
  const { message, cause } = error;
  writeLog('warning', 'Tailscale could not be contacted', {
    error: message,
    ...(cause !== undefined && { cause: describeError(cause) }),
  });
  return { ok: false, problem: message };
}

/** Removes what was entered. A client from the installer is used again then. */
export function removeTailscaleClient(database: Database, settings: TailscaleSettings, actor: string): ChangeResult {
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: 'Removed the Tailscale OAuth client',
    actor,
  });
  // Last, because it also works on a full disk, where the event does not.
  rmSync(clientFileIn(settings), { force: true });
  return { ok: true };
}
