import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  porkbunCheckSchema,
  porkbunKeysSchema,
  type ChangeResult,
  type PorkbunCheck,
  type PorkbunKeys,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';
import { DnsProviderError, logProviderFailure } from './dnsProvider';
import { connectToPorkbun } from './porkbun';

const checkKey = 'porkbun_check';

type KeySettings = Pick<WorkerSettings, 'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY'>;
export type PorkbunSettings = KeySettings & Pick<WorkerSettings, 'FLEET_BASE_DOMAIN' | 'FLEET_PORKBUN_ADDRESS'>;

type SavedKeys = { state: 'missing' } | { state: 'unreadable' } | { state: 'set'; keys: PorkbunKeys };

const keysFileIn = (settings: KeySettings) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), 'porkbun');

/** Read from the file each time, so that new keys also work in the worker at once. */
export function readPorkbunKeys(settings: KeySettings): SavedKeys {
  const file = keysFileIn(settings);
  if (!existsSync(file)) return { state: 'missing' };
  if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
  try {
    const keys = porkbunKeysSchema.parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
    return { state: 'set', keys };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The Porkbun API keys cannot be decrypted', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

const readCheck = (database: Reader) => readSavedSetting(database, checkKey, porkbunCheckSchema);

export function readPorkbunAccess(database: Database, settings: PorkbunSettings) {
  const { state } = readPorkbunKeys(settings);
  return {
    state,
    baseDomain: settings.FLEET_BASE_DOMAIN ?? null,
    check: state === 'set' ? readCheck(database) : null,
  };
}

/** Whether the keys are there and the last test found nothing wrong. */
export const isPorkbunReady = (database: Reader, settings: KeySettings): boolean =>
  readPorkbunKeys(settings).state === 'set' && readCheck(database)?.problems.length === 0;

/** Asks Porkbun whether Fleet can create the names of machines with these keys. */
async function checkKeys(keys: PorkbunKeys, settings: PorkbunSettings): Promise<PorkbunCheck> {
  const { FLEET_BASE_DOMAIN: baseDomain, FLEET_PORKBUN_ADDRESS: address } = settings;
  const porkbun = connectToPorkbun({ address, keys });
  const { seenFrom, canChangeDns } = await porkbun.checkKeys();
  const problems = canChangeDns ? [] : ['This key may not change DNS records. Give it the DNS permission at Porkbun'];
  if (baseDomain) {
    problems.push(...(await findDomainProblems(porkbun, baseDomain)));
  } else {
    problems.push('Fleet does not know the domain of your machines. Set fleet_base_domain and run install.sh again');
  }
  return { checkedAt: new Date().toISOString(), seenFrom, problems };
}

async function findDomainProblems(porkbun: ReturnType<typeof connectToPorkbun>, domain: string): Promise<string[]> {
  const found = (await porkbun.listDomains()).find(({ name }) => name === domain);
  if (!found) return [`This key cannot see the domain ${domain}. Add it to the key at Porkbun`];
  if (!found.isApiAccessOn) return [`API access is off for ${domain}. Turn it on in its settings at Porkbun`];
  const { areNameserversOk } = await porkbun.checkDomain(domain);
  return areNameserversOk === false
    ? [`${domain} does not use Porkbun's nameservers, so names that Fleet creates there have no effect`]
    : [];
}

/** Saves the keys when Porkbun accepts them. What else is wrong is shown and does not keep them from being saved. */
export async function savePorkbunKeys(
  database: Database,
  settings: PorkbunSettings,
  keys: PorkbunKeys,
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
    const check = await checkKeys(keys, settings);
    writeSealedFile(keysFileIn(settings), JSON.stringify(keys), secretKey, () =>
      database.transaction((transaction) => {
        writeSavedSetting(transaction, checkKey, check);
        recordEvent(transaction, {
          machineId: null,
          type: 'integration_changed',
          message: 'Saved the Porkbun API key',
          actor,
        });
      }),
    );
    return { ok: true };
  } catch (error) {
    return describeFailure(error);
  }
}

/** Tests the saved keys again. */
export async function testPorkbunKeys(
  database: Database,
  settings: PorkbunSettings,
): Promise<ChangeResult<{ hasProblems: boolean }>> {
  const saved = readPorkbunKeys(settings);
  if (saved.state !== 'set') return { ok: false, problem: 'Enter the Porkbun API keys first' };
  let check: PorkbunCheck;
  try {
    check = await checkKeys(saved.keys, settings);
  } catch (error) {
    // Porkbun being away or busy says nothing about the keys, so the earlier result stays.
    if (!(error instanceof DnsProviderError) || error.isTemporary || !error.wasRefused) return describeFailure(error);
    check = { checkedAt: new Date().toISOString(), seenFrom: null, problems: [error.message] };
  }
  writeSavedSetting(database, checkKey, check);
  return { ok: true, hasProblems: check.problems.length > 0 };
}

function describeFailure(error: unknown): { ok: false; problem: string } {
  if (!(error instanceof DnsProviderError)) throw error;
  logProviderFailure('Porkbun could not be contacted', error);
  return { ok: false, problem: error.message };
}

export function removePorkbunKeys(database: Database, settings: PorkbunSettings, actor: string): ChangeResult {
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: 'Removed the Porkbun API key',
    actor,
  });
  // Last, because it also works on a full disk, where the event does not.
  rmSync(keysFileIn(settings), { force: true });
  return { ok: true };
}
