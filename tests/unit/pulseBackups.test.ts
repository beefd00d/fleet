import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readPulseBackups, requestPulseBackup } from '../../src/server/backups/pulseBackups';
import { createTemporaryDirectory } from '../testDatabase';

const backup = {
  name: 'pulse-manual-2026-12-31T08-30-00.000Z.tar.gz',
  reason: 'manual',
  createdAt: '2026-12-31T08:30:00.000Z',
  sizeBytes: 5,
};
const now = Date.parse('2026-12-31T09:00:00.000Z');

function prepareHost(report?: object) {
  const hostDirectory = createTemporaryDirectory();
  mkdirSync(join(hostDirectory, 'request'));
  mkdirSync(join(hostDirectory, 'status'));
  if (report) writeFileSync(join(hostDirectory, 'status/pulse-backups.json'), JSON.stringify(report));
  return { hostDirectory, requestFile: join(hostDirectory, 'request/pulse-backup') };
}

it('asks for nothing on a machine without Pulse', () => {
  const { hostDirectory, requestFile } = prepareHost();
  expect(requestPulseBackup(hostDirectory, 'scheduled')).toBe(false);
  expect(requestPulseBackup(undefined, 'scheduled')).toBe(false);
  expect(existsSync(requestFile)).toBe(false);
  expect(readPulseBackups(hostDirectory)).toBeNull();
});

it('asks the machine, and shows that until it has an answer', () => {
  const { hostDirectory, requestFile } = prepareHost({ runningSince: null, last: null, backups: [backup] });
  expect(readPulseBackups(hostDirectory)).toEqual({ backups: [backup], problem: null, isRunning: false });
  expect(requestPulseBackup(hostDirectory, 'scheduled')).toBe(true);
  expect(readFileSync(requestFile, 'utf8')).toBe('scheduled');
  expect(readPulseBackups(hostDirectory)?.isRunning).toBe(true);
  // The service of the machine is off.
  utimesSync(requestFile, new Date(0), new Date(0));
  expect(readPulseBackups(hostDirectory)?.isRunning).toBe(false);
});

it('does not make a backup of Fleet fail when it cannot ask', () => {
  const { hostDirectory } = prepareHost({ runningSince: null, last: null, backups: [] });
  rmSync(join(hostDirectory, 'request'), { recursive: true });
  expect(requestPulseBackup(hostDirectory, 'scheduled')).toBe(false);
});

it.each([
  ['2026-12-31T08:59:00.000Z', true],
  ['2026-12-31T08:00:00.000Z', false],
])('takes a backup that began at %s for one that runs: %s', (runningSince, isRunning) => {
  const { hostDirectory } = prepareHost({ runningSince, last: null, backups: [] });
  expect(readPulseBackups(hostDirectory, now)?.isRunning).toBe(isRunning);
});

it.each(['skipped', 'failed'])('has the reason of one that was %s', (result) => {
  const last = { action: 'backup', result, message: 'Pulse is stopped.', at: '2026-12-31T08:30:00.000Z' };
  const { hostDirectory } = prepareHost({ runningSince: null, last, backups: [] });
  expect(readPulseBackups(hostDirectory)?.problem).toBe('Pulse is stopped.');
});
