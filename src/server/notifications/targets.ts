import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  notificationFormatLabels,
  notificationFormats,
  notificationTargetSchema,
  targetStateSchema,
  type ChangeResult,
  type NotificationFormat,
  type NotificationTarget,
  type NotificationTargetChange,
  type TargetState,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { setting } from '../database/schema';
import { recordEvent } from '../events/events';
import { writeLog } from '../log';
import { readSavedSetting, saveFormChange, writeSavedSetting } from '../savedSettings';
import { readSealedFile, writeSealedFile } from '../secrets/sealedFile';
import { integrationKeysDirectoryIn, type WorkerSettings } from '../settings';
import { sendMessage, type SendOutcome } from './sendMessage';

export type NotificationSettings = Pick<
  WorkerSettings,
  'FLEET_DATA_DIRECTORY' | 'FLEET_SECRET_KEY' | 'FLEET_DISCORD_ADDRESS'
>;

type SavedTargets = { state: 'missing' } | { state: 'unreadable' } | { state: 'set'; targets: NotificationTarget[] };

export const unreadableTargetsProblem =
  'The addresses for notifications cannot be opened. Enter them again in Settings > Notifications';

const targetsFileIn = (settings: NotificationSettings) =>
  join(integrationKeysDirectoryIn(settings.FLEET_DATA_DIRECTORY), 'notifications');

/** Read from the file each time, so that a new address also works in the worker at once. */
export function readTargets(settings: NotificationSettings): SavedTargets {
  const file = targetsFileIn(settings);
  if (!existsSync(file)) return { state: 'missing' };
  if (!settings.FLEET_SECRET_KEY) return { state: 'unreadable' };
  try {
    const targets = z
      .array(notificationTargetSchema)
      .parse(JSON.parse(readSealedFile(file, settings.FLEET_SECRET_KEY)));
    return { state: 'set', targets };
  } catch (error) {
    // Only the type, because the message of a failed parse can repeat what it read.
    writeLog('error', 'The addresses for notifications cannot be opened', {
      error: error instanceof Error ? error.name : 'unknown',
    });
    return { state: 'unreadable' };
  }
}

const stateKeyOf = (format: NotificationFormat) => `notification_target_${format}`;

export const readTargetState = (database: Reader, format: NotificationFormat): TargetState | null =>
  readSavedSetting(database, stateKeyOf(format), targetStateSchema);

export const writeTargetState = (
  database: Pick<Database, 'insert'>,
  format: NotificationFormat,
  state: Omit<TargetState, 'checkedAt'>,
) => writeSavedSetting(database, stateKeyOf(format), { ...state, checkedAt: new Date().toISOString() });

/** What was learned about the address from before says nothing about a new one. */
const forgetTargetState = (database: Pick<Database, 'delete'>, format: NotificationFormat) =>
  database
    .delete(setting)
    .where(eq(setting.key, stateKeyOf(format)))
    .run();

const workingState = { problem: null, failures: 0, retryAt: null };

const findAddress = (saved: SavedTargets, format: NotificationFormat): string | undefined =>
  saved.state === 'set' ? saved.targets.find((target) => target.format === format)?.address : undefined;

/** With the addresses, so only for the page where the owner edits them. Whoever has one can post to it. */
export function readTargetAccess(database: Reader, settings: NotificationSettings) {
  const saved = readTargets(settings);
  return notificationFormats.map((format) => {
    const address = findAddress(saved, format);
    const check = address === undefined ? null : readTargetState(database, format);
    const state = saved.state === 'set' && address === undefined ? ('missing' as const) : saved.state;
    return {
      format,
      state,
      address: address ?? '',
      check: check && { checkedAt: check.checkedAt, problem: check.problem },
    };
  });
}

const sendTestMessage = (target: NotificationTarget, settings: NotificationSettings) =>
  sendMessage(
    target,
    {
      id: crypto.randomUUID(),
      kind: 'test',
      severity: null,
      machineName: null,
      title: 'Test message from Fleet',
      body: 'Messages from Fleet arrive here.',
      createdAt: new Date(),
    },
    { discordAddress: settings.FLEET_DISCORD_ADDRESS },
  );

const describeOutcome = (outcome: SendOutcome): ChangeResult =>
  outcome.status === 'delivered' ? { ok: true } : { ok: false, problem: outcome.problem };

/** Saves the address without a test message, unless another one was saved since the form was filled. */
export function saveTarget(
  database: Database,
  settings: NotificationSettings,
  { seen, target }: NotificationTargetChange,
  actor: string,
): ChangeResult {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  if (!secretKey) {
    return {
      ok: false,
      problem: 'Fleet has no key to lock secrets with (FLEET_SECRET_KEY). Run install.sh again to get one',
    };
  }
  const saved = readTargets(settings);
  return saveFormChange({ seen, value: target.address }, findAddress(saved, target.format) ?? '', () => {
    const others = saved.state === 'set' ? saved.targets.filter(({ format }) => format !== target.format) : [];
    writeTargets(settings, secretKey, [...others, target], () =>
      database.transaction((transaction) => {
        forgetTargetState(transaction, target.format);
        recordTargetEvent(transaction, 'Saved', target.format, actor);
      }),
    );
    return { ok: true };
  });
}

const writeTargets = (
  settings: NotificationSettings,
  secretKey: string,
  targets: NotificationTarget[],
  saveRest: () => void,
) => writeSealedFile(targetsFileIn(settings), JSON.stringify(targets), secretKey, saveRest);

const recordTargetEvent = (
  database: Pick<Database, 'insert'>,
  action: 'Saved' | 'Removed',
  format: NotificationFormat,
  actor: string,
) =>
  recordEvent(database, {
    machineId: null,
    type: 'integration_changed',
    message: `${action} the address for notifications: ${notificationFormatLabels[format]}`,
    actor,
  });

/** Sends a test message to the address that is in use. */
export async function testTarget(
  database: Database,
  settings: NotificationSettings,
  format: NotificationFormat,
): Promise<ChangeResult> {
  const saved = readTargets(settings);
  const target = saved.state === 'set' ? saved.targets.find((one) => one.format === format) : undefined;
  if (!target) return { ok: false, problem: 'Enter the address first' };
  const result = describeOutcome(await sendTestMessage(target, settings));
  // The result says nothing about an address that was saved meanwhile.
  if (findAddress(readTargets(settings), format) !== target.address) return result;
  const failures = (readTargetState(database, format)?.failures ?? 0) + 1;
  // A failed test does not make the messages wait.
  writeTargetState(database, format, result.ok ? workingState : { problem: result.problem, failures, retryAt: null });
  return result;
}

/** When none of the addresses can be opened, this removes all of them. */
export function removeTarget(
  database: Database,
  settings: NotificationSettings,
  format: NotificationFormat,
  actor: string,
): ChangeResult {
  const { FLEET_SECRET_KEY: secretKey } = settings;
  const saved = readTargets(settings);
  const others = saved.state === 'set' ? saved.targets.filter((target) => target.format !== format) : [];
  if (others.length > 0 && secretKey) {
    writeTargets(settings, secretKey, others, () => recordTargetEvent(database, 'Removed', format, actor));
    return { ok: true };
  }
  recordTargetEvent(database, 'Removed', format, actor);
  // Last, because it also works on a full disk, where the event does not.
  rmSync(targetsFileIn(settings), { force: true });
  return { ok: true };
}
