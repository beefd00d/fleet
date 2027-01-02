import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { describeKeys } from '../../src/server/setup/gettingStarted';
import { event, integrationState, setting, taskRequest } from '../../src/server/database/schema';
import { readServiceHealth } from '../../src/server/integrations/serviceHealth';
import {
  readTailscaleAccess,
  readTailscaleClient,
  removeTailscaleClient,
  saveTailscaleClient,
  testTailscaleClient,
  type TailscaleSettings,
} from '../../src/server/integrations/tailscaleAccess';
import { exampleAuthKey, exampleClient, startFakeTailscale, type FakeTailscale } from '../fakeTailscale';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const actor = 'owner@example.dev';
let database: Database;
let settings: TailscaleSettings;
let tailscale: FakeTailscale;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  tailscale = await startFakeTailscale();
  onTestFinished(() => tailscale.stop());
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_TAILSCALE_ADDRESS: tailscale.address,
  };
});

const save = () => saveTailscaleClient(database, settings, exampleClient, actor);
const read = () => readTailscaleAccess(database, settings);
const fromInstaller = {
  FLEET_TAILSCALE_CLIENT_ID: 'kInstallerCNTRL',
  FLEET_TAILSCALE_CLIENT_SECRET: 'tskey-client-kInstallerCNTRL-abc',
};

describe('the client of Tailscale', () => {
  it('is tested, then kept in a locked file and nowhere else', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => log.mockRestore());
    expect(read()).toEqual({ state: 'missing', clientId: null, source: null, check: null });
    expect(await save()).toEqual({ ok: true });
    expect(read()).toMatchObject({
      state: 'set',
      clientId: exampleClient.clientId,
      source: 'entered',
      check: { problems: [], notes: [] },
    });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).toBe('done');

    const directory = join(settings.FLEET_DATA_DIRECTORY, 'integrations');
    expect(readdirSync(directory)).toEqual(['tailscale']);
    expect(statSync(join(directory, 'tailscale')).mode & 0o777).toBe(0o600);
    const saved = JSON.stringify([
      database.select().from(setting).all(),
      database.select().from(event).all(),
      readFileSync(join(directory, 'tailscale'), 'latin1'),
      log.mock.calls,
    ]);
    for (const hidden of [exampleClient.clientId, exampleClient.clientSecret, exampleAuthKey]) {
      expect(saved).not.toContain(hidden);
    }
    expect(JSON.stringify(read())).not.toContain(exampleClient.clientSecret);
  });

  it('is read soon after it was saved, and nothing is called wrong before', async () => {
    const health = () => readServiceHealth(database, settings).find(({ key }) => key === 'tailscale');
    const problem = 'Tailscale is not set up. Enter its OAuth client in Settings > Integrations';
    database.insert(integrationState).values({ integration: 'tailscale', problem }).run();
    expect(health()).toMatchObject({ isSetUp: false, problem });
    await save();
    expect(health()).toMatchObject({ isSetUp: true, problem: null, lastSuccessAt: null });
    expect(database.select().from(taskRequest).all()).toMatchObject([{ taskKey: 'tailscale_read', actor }]);
  });

  it('is tested with a key that can do almost nothing and is deleted', async () => {
    await save();
    expect(tailscale.created).toMatchObject([
      {
        expirySeconds: 1,
        capabilities: {
          devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: ['tag:server'] } },
        },
      },
    ]);
    expect(tailscale.keys).toEqual([]);
  });

  it('is not saved when Tailscale refuses it or Fleet cannot lock it', async () => {
    const wrong = { ...exampleClient, clientSecret: 'tskey-client-other' };
    expect(await saveTailscaleClient(database, settings, wrong, actor)).toEqual({
      ok: false,
      problem: 'Tailscale does not accept this client ID and secret',
    });
    settings = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('FLEET_SECRET_KEY') as string });
    expect(readTailscaleClient(settings)).toEqual({ state: 'missing' });
  });

  it.each([
    ['hasKeysScope', 'Auth Keys: Write'],
    ['hasServerTag', 'tag:server'],
  ] as const)('is saved with a remark that names what is missing: %s', async (right, missing) => {
    tailscale[right] = false;
    expect(await save()).toEqual({ ok: true });
    expect(read().check?.problems).toEqual([expect.stringContaining(missing)]);
    expect(describeKeys(readTailscaleAccess(database, settings)).state).not.toBe('done');
    tailscale[right] = true;
    expect(await testTailscaleClient(database, settings)).toEqual({ ok: true, hasProblems: false });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).toBe('done');
  });

  it('is ready without the right to read devices, with a note', async () => {
    tailscale.hasDevicesScope = false;
    await save();
    expect(read().check).toMatchObject({ problems: [], notes: [expect.stringContaining('Devices, Core: Read')] });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).toBe('done');
  });

  it('is ready when only the key of the test could not be deleted, with a note', async () => {
    tailscale.canDeleteKeys = false;
    await save();
    expect(read().check).toMatchObject({ problems: [], notes: [expect.stringContaining('did not delete')] });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).toBe('done');
  });

  it('of the installer is tested again after its secret changed, and never shows a secret in the place of the ID', async () => {
    const { clientId: FLEET_TAILSCALE_CLIENT_ID, clientSecret } = exampleClient;
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID, FLEET_TAILSCALE_CLIENT_SECRET: 'tskey-client-typo' };
    await testTailscaleClient(database, settings);
    expect(read().check?.problems).toHaveLength(1);
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_SECRET: clientSecret };
    expect(read().check).toBeNull();
    settings = { ...settings, FLEET_TAILSCALE_CLIENT_ID: clientSecret };
    expect(JSON.stringify(read())).not.toContain(clientSecret);
  });

  it('keeps the earlier result when Tailscale is away', async () => {
    await save();
    await tailscale.stop();
    expect(await testTailscaleClient(database, settings)).toEqual({
      ok: false,
      problem: 'Tailscale cannot be reached',
    });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).toBe('done');
  });

  it('that was entered comes before the one of the installer, which needs its own test', async () => {
    settings = { ...settings, ...fromInstaller };
    expect(read()).toMatchObject({ state: 'set', source: 'installer', clientId: 'kInstallerCNTRL', check: null });
    expect(describeKeys(readTailscaleAccess(database, settings)).state).not.toBe('done');
    await save();
    expect(read()).toMatchObject({ source: 'entered', clientId: exampleClient.clientId });
    removeTailscaleClient(database, settings, actor);
    expect(read()).toMatchObject({ source: 'installer', check: null });
    expect(await testTailscaleClient(database, settings)).toEqual({ ok: true, hasProblems: true });
  });

  it('stays as it was when the database cannot save the change, such as with a full disk', async () => {
    await save();
    database.$client.exec(
      "create trigger full_disk before insert on event begin select raise(abort, 'database or disk is full'); end",
    );
    // Another file would have other bytes, even with the same client.
    const file = join(settings.FLEET_DATA_DIRECTORY, 'integrations', 'tailscale');
    const before = readFileSync(file);
    await expect(save()).rejects.toThrow();
    expect(() => removeTailscaleClient(database, settings, actor)).toThrow();
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'integrations'))).toEqual(['tailscale']);
  });

  it('that cannot be opened is not replaced by the one of the installer', async () => {
    await save();
    const other = { ...settings, ...fromInstaller, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(readTailscaleAccess(database, other)).toMatchObject({ state: 'unreadable', check: null });
  });
});
