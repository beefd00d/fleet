import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { event, job, machine, schedule, scheduleRun } from '../../src/server/database/schema';
import type { Database } from '../../src/server/database/connection';
import { claimJob } from '../../src/server/jobs/claimJob';
import {
  checkForReleases,
  parseGithubReleases,
  readKnownReleases,
  withoutSetupLine,
} from '../../src/server/updates/releases';
import {
  getCurrentVersion,
  getUpdateState,
  isUpdating,
  settleUpdate,
  startUpdate,
} from '../../src/server/updates/updates';
import { addMissingSchedules } from '../../src/server/schedules/schedules';
import { parseWorkerSettings } from '../../src/server/settings';
import { runDueTasks } from '../../src/worker/scheduledTasks';
import { compareVersions, versionSchema, type UpdateReport } from '../../src/shared';
import { createDatabase, createTemporaryDirectory, prepareMachines } from '../testDatabase';

const actor = 'alex@example.dev';
const newer = '99.0.0';
const older = '0.0.1';
const releasesAddress = 'https://api.example.dev/releases';

const githubRelease = (version: string, values: Record<string, unknown> = {}) => ({
  tag_name: `v${version}`,
  body: 'What changed\n\nMachine setup: unchanged',
  html_url: `https://github.com/example/fleet/releases/tag/v${version}`,
  draft: false,
  prerelease: false,
  published_at: '2026-12-29T10:00:00Z',
  ...values,
});

const answerWith = (status: number, body: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve(new Response(JSON.stringify(body), { status }))),
  );

/** A machine with an updater that has installed this version, and a newer release. */
async function prepareFleet({ previous = null as { version: string; until: string } | null } = {}) {
  const database = await createDatabase();
  const hostDirectory = createTemporaryDirectory();
  mkdirSync(join(hostDirectory, 'request'));
  mkdirSync(join(hostDirectory, 'status'));
  writeFileSync(
    join(hostDirectory, 'status/installed.json'),
    JSON.stringify({ version: getCurrentVersion(), built: false, installedAt: new Date().toISOString(), previous }),
  );
  answerWith(200, [githubRelease(newer)]);
  await checkForReleases(database, releasesAddress);
  const requestFile = join(hostDirectory, 'request/version');
  const report = (values: Partial<UpdateReport>) =>
    writeFileSync(
      join(hostDirectory, 'status/update.json'),
      JSON.stringify({
        action: 'update',
        version: newer,
        from: getCurrentVersion(),
        phase: 'checking',
        result: null,
        message: '',
        changesMachineSetup: false,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        ...values,
      }),
    );
  return { database, hostDirectory, requestFile, report };
}

const listMessages = (database: Database) =>
  database
    .select({ message: event.message })
    .from(event)
    .all()
    .map(({ message }) => message);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('versions', () => {
  it.each(['1.2', '1.2.3.4', '01.2.3', 'v1.2.3', '1.2.3-beta', '1.2.3\n', ' 1.2.3', '1.2.x', '1234567.0.0', ''])(
    'refuses "%s"',
    (text) => expect(versionSchema.safeParse(text).success).toBe(false),
  );

  it('compares numbers, not text', () => {
    expect(compareVersions('0.10.0', '0.9.9')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.1')).toBeLessThan(0);
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });
});

describe('the list of releases', () => {
  it('has only published versions, newest first', () => {
    const releases = parseGithubReleases([
      githubRelease('0.9.0'),
      githubRelease('0.10.0', { body: 'Text\r\nMachine setup: changed\r\n' }),
      githubRelease('0.11.0', { draft: true, published_at: null }),
      githubRelease('0.12.0', { prerelease: true }),
      githubRelease('0.13.0', { tag_name: 'nightly' }),
      githubRelease('0.8.0', { body: null }),
    ]);
    expect(releases.map(({ version, changesMachineSetup }) => [version, changesMachineSetup])).toEqual([
      ['0.10.0', true],
      ['0.9.0', false],
      ['0.8.0', false],
    ]);
  });

  it.each([
    ['Text\r\n\r\nMachine setup: changed\r\n', 'Text'],
    ['Text\n\nMachine setup: unchanged', 'Text'],
    ['If it says Machine setup: changed, run it', 'If it says Machine setup: changed, run it'],
  ])('shows the notes %j without the line for the program', (notes, shown) => {
    expect(withoutSetupLine(notes)).toBe(shown);
  });

  it('keeps the known releases when GitHub does not answer', async () => {
    const { database } = await prepareFleet();
    answerWith(500, {});
    await checkForReleases(database, releasesAddress);
    const known = readKnownReleases(database);
    expect(known?.releases.map(({ version }) => version)).toEqual([newer]);
    expect(known?.problem).toBeTruthy();
  });
});

describe('startUpdate', () => {
  it('writes only the version number, and stops new jobs', async () => {
    const { database, hostDirectory, requestFile } = await prepareFleet();
    database.insert(job).values({ type: 'example' }).run();
    expect(startUpdate(database, hostDirectory, { version: newer, actor })).toEqual({ ok: true });
    expect(readFileSync(requestFile, 'utf8')).toBe(newer);
    expect(isUpdating(database, hostDirectory)).toBe(true);
    expect(claimJob(database, ['example'])).toBeUndefined();
    expect(startUpdate(database, hostDirectory, { version: newer, actor })).toMatchObject({ ok: false });
  });

  it('is refused while a job is running', async () => {
    const { database, hostDirectory, requestFile } = await prepareFleet();
    database.insert(job).values({ type: 'example' }).run();
    claimJob(database, ['example']);
    expect(startUpdate(database, hostDirectory, { version: newer, actor })).toMatchObject({ ok: false });
    expect(existsSync(requestFile)).toBe(false);
    expect(isUpdating(database, hostDirectory)).toBe(false);
  });

  it.each([older, '98.0.0', getCurrentVersion()])(
    'refuses %s, which nobody released or is not newer',
    async (version) => {
      const { database, hostDirectory, requestFile } = await prepareFleet();
      expect(startUpdate(database, hostDirectory, { version, actor })).toMatchObject({ ok: false });
      expect(existsSync(requestFile)).toBe(false);
    },
  );

  it('goes back to the version from before, until the time is over', async () => {
    const previous = { version: older, until: new Date(Date.now() + 60_000).toISOString() };
    const { database, hostDirectory, requestFile } = await prepareFleet({ previous });
    expect(startUpdate(database, hostDirectory, { version: older, actor })).toEqual({ ok: true });
    expect(readFileSync(requestFile, 'utf8')).toBe(older);

    const late = await prepareFleet({ previous: { ...previous, until: new Date(Date.now() - 1).toISOString() } });
    expect(getUpdateState(late.database, late.hostDirectory).previous).toBeNull();
    expect(startUpdate(late.database, late.hostDirectory, { version: older, actor })).toMatchObject({ ok: false });
  });

  it('is refused without an updater', async () => {
    const { database } = await prepareFleet();
    expect(startUpdate(database, undefined, { version: newer, actor })).toMatchObject({ ok: false });
  });

  it('lets work go on when the request cannot be written', async () => {
    const { database, hostDirectory } = await prepareFleet();
    mkdirSync(join(hostDirectory, 'request/version'));
    expect(startUpdate(database, hostDirectory, { version: newer, actor })).toMatchObject({ ok: false });
    expect(isUpdating(database, hostDirectory)).toBe(false);
  });
});

describe('settleUpdate', () => {
  it('waits for the result, also when an earlier report is still there', async () => {
    const { database, hostDirectory, report } = await prepareFleet();
    report({ result: 'undone', startedAt: '2026-01-01T00:00:00.000Z' });
    startUpdate(database, hostDirectory, { version: newer, actor });
    settleUpdate(database, hostDirectory);
    expect(isUpdating(database, hostDirectory)).toBe(true);
    report({});
    settleUpdate(database, hostDirectory);
    expect(isUpdating(database, hostDirectory)).toBe(true);
    report({ result: 'undone', message: 'It did not start.' });
    settleUpdate(database, hostDirectory);
    expect(isUpdating(database, hostDirectory)).toBe(false);
    expect(listMessages(database)).toEqual([
      `Requested an update to Fleet ${newer}`,
      `Change to Fleet ${newer}: undone. It did not start.`,
    ]);
  });

  it('gives up when the updater does not react, and takes the request back', async () => {
    const { database, hostDirectory, requestFile } = await prepareFleet();
    startUpdate(database, hostDirectory, { version: newer, actor });
    settleUpdate(database, hostDirectory, Date.now() + 59_000);
    expect(isUpdating(database, hostDirectory)).toBe(true);
    settleUpdate(database, hostDirectory, Date.now() + 61_000);
    expect(isUpdating(database, hostDirectory)).toBe(false);
    expect(existsSync(requestFile)).toBe(false);
    expect(getUpdateState(database, hostDirectory).request?.problem).toContain('did not react');
  });

  it('waits for going back, although the request that comes with the old database is days old', async () => {
    const { database, hostDirectory, report } = await prepareFleet();
    startUpdate(database, hostDirectory, { version: newer, actor });
    const later = Date.now() + 5 * 86_400_000;
    report({ action: 'go_back', version: older, startedAt: new Date(later).toISOString() });
    settleUpdate(database, hostDirectory, later + 60_000);
    expect(getUpdateState(database, hostDirectory).request).toMatchObject({ isRunning: true, problem: null });
    settleUpdate(database, hostDirectory, later + 3_600_000);
    expect(getUpdateState(database, hostDirectory).request).toMatchObject({ isRunning: false });
  });

  it('starts no work during a change that was started on the machine', async () => {
    const { database, hostDirectory, report } = await prepareFleet();
    report({});
    expect(isUpdating(database, hostDirectory)).toBe(true);
    expect(startUpdate(database, hostDirectory, { version: newer, actor })).toMatchObject({ ok: false });
    report({ startedAt: new Date(Date.now() - 3_600_000).toISOString() });
    expect(isUpdating(database, hostDirectory)).toBe(false);
    report({ result: 'succeeded' });
    expect(isUpdating(database, hostDirectory)).toBe(false);
  });

  it('starts no scheduled task that is due during a change', async () => {
    // The monthly task would be due too on the first days of a month.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-15T12:00:00Z') });
    onTestFinished(() => void vi.useRealTimers());
    const { database, hostDirectory, report } = await prepareFleet();
    const settings = parseWorkerSettings({
      FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
      FLEET_HOST_DIRECTORY: hostDirectory,
    });
    addMissingSchedules(database);
    const createdAt = new Date(Date.now() - 3 * 86_400_000);
    database.update(schedule).set({ createdAt, updatedAt: createdAt }).run();
    report({});
    await runDueTasks(database, settings, { signal: new AbortController().signal, besideLoop: new Map() });
    expect(database.select().from(scheduleRun).all()).toEqual([]);
    report({ result: 'succeeded' });
    await runDueTasks(database, settings, { signal: new AbortController().signal, besideLoop: new Map() });
    expect(database.select().from(scheduleRun).all()).toHaveLength(9);
  });

  it('accepts the newer report of going back, which brings an old request with it', async () => {
    const { database, hostDirectory, report } = await prepareFleet();
    startUpdate(database, hostDirectory, { version: newer, actor });
    report({
      action: 'go_back',
      version: older,
      result: 'succeeded',
      startedAt: new Date(Date.now() + 1000).toISOString(),
    });
    settleUpdate(database, hostDirectory, Date.now() + 86_400_000);
    expect(getUpdateState(database, hostDirectory).request).toMatchObject({ isRunning: false, problem: null });
  });
});

it('a machine can be claimed again after the update', async () => {
  const { database, hostDirectory, report } = await prepareFleet();
  const { id } = prepareMachines(database).addMachine({ name: 'atlas' });
  database.insert(job).values({ type: 'example', machineId: id }).run();
  startUpdate(database, hostDirectory, { version: newer, actor });
  report({ result: 'succeeded' });
  settleUpdate(database, hostDirectory);
  expect(claimJob(database, ['example'])).toMatchObject({ machineId: id });
  expect(database.select().from(machine).all()).toHaveLength(1);
});
