import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { event, job, jobStep } from '../../src/server/database/schema';
import { dokployReadAccess, dokploySetupAccess } from '../../src/server/dokploy/dokployAccess';
import { describeDokploy, readSavedKeys, removeKeys } from '../../src/server/dokploy/dokployKeys';
import { startKeyTest } from '../../src/server/dokploy/startKeyTest';
import { runJobAgain } from '../../src/server/jobs/changeJobs';
import { claimJob } from '../../src/server/jobs/claimJob';
import { readJobLog } from '../../src/server/jobs/readJobs';
import { parseWorkerSettings, type WorkerSettings } from '../../src/server/settings';
import { changeSkipped, describeKeys, readGettingStarted } from '../../src/server/setup/gettingStarted';
import { jobDefinitions } from '../../src/worker/jobDefinitions';
import { runJob } from '../../src/worker/runJob';
import { readOnlyKey, setupKey, startFakeDokploy, type FakeDokploy } from '../fakeDokploy';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
const keys = { readKey: readOnlyKey, setupKey };
const panelAddress = 'https://atlas.example.ts.net:8444';

let database: Database;
let settings: WorkerSettings;
let dokploy: FakeDokploy;

beforeEach(async () => {
  dokploy = await startFakeDokploy();
  onTestFinished(() => dokploy.stop());
  database = await createDatabase();
  const hostDirectory = createTemporaryDirectory();
  settings = parseWorkerSettings({
    FLEET_DATA_DIRECTORY: createTemporaryDirectory(),
    FLEET_SECRET_KEY: 'a1'.repeat(32),
    FLEET_HOST_DIRECTORY: hostDirectory,
  });
  mkdirSync(join(hostDirectory, 'status'));
  writeFileSync(
    join(hostDirectory, 'status', 'dokploy.json'),
    JSON.stringify({ address: dokploy.address, panelAddress }),
  );
});

async function test(entered: typeof keys | null) {
  const started = startKeyTest(database, settings, { keys: entered, actor });
  if (!started.ok) throw new Error(started.problem);
  const claimed = claimJob(database, ['test_dokploy_keys']);
  if (!claimed) throw new Error('There is no job');
  await runJob(claimed, { database, settings, definitions: jobDefinitions, stopping: new AbortController().signal });
  const ended = database.select().from(job).where(eq(job.id, started.jobId)).get();
  const step = database.select().from(jobStep).where(eq(jobStep.jobId, started.jobId)).get();
  return { jobId: started.jobId, status: ended?.status, note: step?.error ?? null };
}
const state = () => describeDokploy(database, settings);

describe('the keys of Dokploy', () => {
  it('are tested by the worker and saved only then, without leaving them anywhere else', async () => {
    expect(state()).toEqual({ state: 'missing', panelAddress, check: null });
    const { jobId, status } = await test(keys);
    expect(status).toBe('succeeded');
    expect(state()).toMatchObject({ state: 'set', check: { problems: [] } });
    expect(describeKeys(state()).state).toBe('done');
    expect(readSavedKeys(settings)).toEqual(keys);
    const stored = JSON.stringify([
      database.select().from(job).all(),
      database.select().from(jobStep).all(),
      database.select().from(event).all(),
      readJobLog(database, jobId, null),
      state(),
    ]);
    const files = readdirSync(settings.FLEET_DATA_DIRECTORY, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
    for (const text of [stored, ...files]) {
      expect(text).not.toContain(setupKey);
      expect(text).not.toContain(readOnlyKey);
    }
    expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'queued-logins'))).toEqual([]);
    // The test makes nothing in Dokploy.
    expect(dokploy.requests.filter(({ method, body }) => method === 'POST' && JSON.stringify(body) !== '{}')).toEqual(
      [],
    );
  });

  it('are refused when the read-only one can change something, or the other one cannot', async () => {
    const swapped = await test({ readKey: setupKey, setupKey: readOnlyKey });
    expect(swapped.status).toBe('failed');
    expect(swapped.note).toContain('The read-only key can change things in Dokploy');
    expect(swapped.note).toContain('The key for setups has only read access');
    const wrong = await test({ ...keys, setupKey: 'no-key-of-this-dokploy' });
    expect(wrong.note).toContain('The key for setups is not accepted by Dokploy');
    expect(state().state).toBe('missing');
  });

  it('stay as they are when new ones are wrong, and when Dokploy does not answer', async () => {
    await test(keys);
    await test({ readKey: setupKey, setupKey });
    expect(readSavedKeys(settings)).toEqual(keys);
    expect(describeKeys(state()).state).toBe('done');
    dokploy.answers.set('project.all', (response) => response.writeHead(503).end());
    const away = await test(null);
    expect(away.note).toContain('could not be tested');
    expect(describeKeys(state()).state).toBe('done');
  }, 30_000);

  it('end a skip in "Getting started" when they are saved', async () => {
    const readItem = () => readGettingStarted(database, settings).filter(({ key }) => key === 'dokploy');
    expect(readItem()).toMatchObject([{ state: 'missing' }]);
    changeSkipped(database, 'dokploy', true);
    await test(keys);
    expect(readItem()).toEqual([]);
    dokploy.answers.set('project.all', (response) => response.writeHead(401).end());
    await test(null);
    expect(readItem()).toMatchObject([{ state: 'failing', isSkipped: false }]);
  }, 30_000);

  it('are tested once at a time, and not removed meanwhile', async () => {
    await test(keys);
    expect(startKeyTest(database, settings, { keys: null, actor })).toMatchObject({ ok: true });
    expect(startKeyTest(database, settings, { keys, actor })).toMatchObject({
      ok: false,
      problem: expect.stringContaining('is already testing') as string,
    });
    expect(removeKeys(database, settings, actor)).toMatchObject({ ok: false });
    expect(state().state).toBe('set');
  });

  it.each([null, { readKey: readOnlyKey, setupKey }])(
    'are not saved when they went away during a test of %o',
    async (entered) => {
      await test(keys);
      dokploy.answers.set('server.all', (response) => {
        dokploySetupAccess.remove(settings);
        dokployReadAccess.remove(settings);
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('[]');
      });
      const { status, note } = await test(entered);
      expect(status).toBe('failed');
      expect(note).toContain('The keys were changed while Fleet tested them');
      expect(state().state).toBe('missing');
    },
  );

  it('show a warning when a saved one does not work any more', async () => {
    await test(keys);
    dokploy.answers.set('server.all', (response) => response.writeHead(401).end());
    expect((await test(null)).status).toBe('failed');
    expect(state().check?.problems).toEqual([expect.stringContaining('The key for setups is not accepted') as string]);
    expect(describeKeys(state()).state).toBe('failing');
  });

  it('cannot be tested again by the job, because it has them no longer', async () => {
    const { jobId } = await test({ readKey: setupKey, setupKey });
    const settingsOfJob = { actor, settings };
    expect(runJobAgain(database, { jobId, login: null, tryAnyway: false }, settingsOfJob)).toMatchObject({ ok: false });
  });

  it('can be removed, and need to be entered again when they cannot be opened', async () => {
    await test(keys);
    const otherSettings = { ...settings, FLEET_SECRET_KEY: 'b2'.repeat(32) };
    expect(describeDokploy(database, otherSettings)).toMatchObject({ state: 'unreadable', check: null });
    expect(startKeyTest(database, otherSettings, { keys: null, actor })).toMatchObject({ ok: false });
    removeKeys(database, settings, actor);
    expect(state().state).toBe('missing');
  });

  it('need a central machine whose installer said where Dokploy is', () => {
    const withoutPlace = { ...settings, FLEET_HOST_DIRECTORY: undefined };
    expect(startKeyTest(database, withoutPlace, { keys, actor })).toMatchObject({
      ok: false,
      problem: expect.stringContaining('Run install.sh again') as string,
    });
  });
});
