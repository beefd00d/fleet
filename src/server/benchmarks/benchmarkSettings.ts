import { z } from 'zod';
import {
  benchmarkChoiceSchema,
  benchmarkSettingsSchema,
  firstBenchmarkSettings,
  type BenchmarkChoice,
  type BenchmarkSettings,
  type ChangeResult,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machine } from '../database/schema';
import { recordEvent } from '../events/events';
import { readSavedSetting, writeSavedSetting } from '../savedSettings';

const settingsKey = 'benchmark_settings';
const choicesKey = 'benchmark_choices';
const choicesSchema = z.record(z.string(), benchmarkChoiceSchema);

export const readBenchmarkSettings = (database: Reader): BenchmarkSettings =>
  readSavedSetting(database, settingsKey, benchmarkSettingsSchema) ?? firstBenchmarkSettings;

const describe = ({ limitGigabytes, places }: BenchmarkSettings) =>
  `${limitGigabytes} GB, ${places.map(({ name, host }) => `${name} (${host})`).join(', ')}`;

export const saveBenchmarkSettings = (database: Database, settings: BenchmarkSettings, actor: string): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const before = describe(readBenchmarkSettings(transaction));
      const after = describe(settings);
      writeSavedSetting(transaction, settingsKey, settings);
      if (before !== after) {
        const message = `Network test of the benchmarks: from ${before} to ${after}`;
        recordEvent(transaction, { machineId: null, type: 'benchmark_changed', message, actor });
      }
      return { ok: true };
    },
    { behavior: 'immediate' },
  );

const readChoices = (database: Reader) => readSavedSetting(database, choicesKey, choicesSchema) ?? {};

export const readBenchmarkChoice = (database: Reader, machineId: string): BenchmarkChoice =>
  readChoices(database)[machineId] ?? {};

const choiceNames: Readonly<Record<keyof BenchmarkChoice, string>> = {
  network: 'Network test of the benchmarks',
  schedule: 'Benchmarks on the schedule',
};

export const saveBenchmarkChoice = (
  database: Database,
  { machineId, key, isOn }: { machineId: string; key: keyof BenchmarkChoice; isOn: boolean },
  actor: string,
): ChangeResult =>
  database.transaction(
    (transaction): ChangeResult => {
      const existing = new Set(
        transaction
          .select({ id: machine.id })
          .from(machine)
          .all()
          .map(({ id }) => id),
      );
      if (!existing.has(machineId)) return { ok: false, problem: 'This machine no longer exists' };
      const choices = readChoices(transaction);
      const kept = Object.entries({ ...choices, [machineId]: { ...choices[machineId], [key]: isOn } });
      writeSavedSetting(transaction, choicesKey, Object.fromEntries(kept.filter(([id]) => existing.has(id))));
      const message = `${choiceNames[key]}: turned ${isOn ? 'on' : 'off'}`;
      recordEvent(transaction, { machineId, type: 'benchmark_changed', message, actor });
      return { ok: true };
    },
    { behavior: 'immediate' },
  );
