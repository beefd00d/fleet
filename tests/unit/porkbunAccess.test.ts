import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Database } from '../../src/server/database/connection';
import { changeSkipped, describeKeys, readGettingStarted } from '../../src/server/setup/gettingStarted';
import { event, setting } from '../../src/server/database/schema';
import {
  readPorkbunAccess,
  readPorkbunKeys,
  removePorkbunKeys,
  savePorkbunKeys,
  testPorkbunKeys,
  type PorkbunSettings,
} from '../../src/server/integrations/porkbunAccess';
import { exampleKeys, startFakePorkbun, type FakePorkbun } from '../fakePorkbun';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

// The pauses between attempts.
vi.mock('node:timers/promises', () => ({ setTimeout: () => Promise.resolve() }));

const actor = 'owner@example.dev';
let database: Database;
let settings: PorkbunSettings;
let porkbun: FakePorkbun;

beforeEach(async () => {
  const directory = createTemporaryDirectory();
  database = await createDatabase(directory);
  porkbun = await startFakePorkbun();
  onTestFinished(() => porkbun.stop());
  settings = {
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: 'a'.repeat(64),
    FLEET_BASE_DOMAIN: 'example.dev',
    FLEET_PORKBUN_ADDRESS: porkbun.address,
  };
});

const save = () => savePorkbunKeys(database, settings, exampleKeys, actor);

describe('the keys of Porkbun', () => {
  it('are tested, then kept in a locked file and nowhere else', async () => {
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    onTestFinished(() => log.mockRestore());
    expect(readPorkbunAccess(database, settings)).toMatchObject({ state: 'missing', check: null });
    expect(await save()).toEqual({ ok: true });
    expect(readPorkbunKeys(settings)).toEqual({ state: 'set', keys: exampleKeys });
    expect(describeKeys(readPorkbunAccess(database, settings)).state).toBe('done');

    const directory = join(settings.FLEET_DATA_DIRECTORY, 'integrations');
    expect(readdirSync(directory)).toEqual(['porkbun']);
    expect(statSync(join(directory, 'porkbun')).mode & 0o777).toBe(0o600);
    const stored = JSON.stringify([
      database.select().from(setting).all(),
      database.select().from(event).all(),
      readPorkbunAccess(database, settings),
      readFileSync(join(directory, 'porkbun'), 'latin1'),
      log.mock.calls,
    ]);
    expect(stored).not.toContain(exampleKeys.apiKey);
    expect(stored).not.toContain(exampleKeys.secretKey);
  });

  it('are not saved when Porkbun refuses them or Fleet cannot lock them', async () => {
    const wrong = { ...exampleKeys, secretKey: 'sk1_other' };
    expect(await savePorkbunKeys(database, settings, wrong, actor)).toMatchObject({
      ok: false,
      problem: 'Porkbun does not accept this API key and secret',
    });
    settings = { ...settings, FLEET_SECRET_KEY: undefined };
    expect(await save()).toMatchObject({ ok: false, problem: expect.stringContaining('FLEET_SECRET_KEY') as string });
    expect(readPorkbunKeys(settings)).toEqual({ state: 'missing' });
  });

  it('are saved with a remark when they do not fit the domain', async () => {
    settings = { ...settings, FLEET_BASE_DOMAIN: 'example.com' };
    expect(await save()).toEqual({ ok: true });
    expect(readPorkbunAccess(database, settings).check?.problems).toEqual([
      'This key cannot see the domain example.com. Add it to the key at Porkbun',
    ]);
    expect(describeKeys(readPorkbunAccess(database, settings)).state).not.toBe('done');
    settings = { ...settings, FLEET_BASE_DOMAIN: 'example.dev' };
    expect(await testPorkbunKeys(database, settings)).toEqual({ ok: true, hasProblems: false });
    expect(describeKeys(readPorkbunAccess(database, settings)).state).toBe('done');
  });

  it('show in "Getting started" when they stop working, also after the item was skipped once', async () => {
    const read = () =>
      readGettingStarted(database, {
        ...settings,
        FLEET_TAILSCALE_ADDRESS: 'http://127.0.0.1:1',
        FLEET_IPLOCATE_ADDRESS: 'http://127.0.0.1:1',
      }).filter(({ key }) => key === 'porkbun');
    changeSkipped(database, 'porkbun', true);
    expect(read()).toMatchObject([{ isSkipped: true }]);
    await save();
    expect(read()).toEqual([]);
    porkbun.domains = [];
    await testPorkbunKeys(database, settings);
    expect(read()).toMatchObject([{ state: 'failing', isSkipped: false }]);
  });

  it('keep the earlier result when Porkbun is away', async () => {
    await save();
    await porkbun.stop();
    expect(await testPorkbunKeys(database, settings)).toEqual({ ok: false, problem: 'Porkbun cannot be reached' });
    expect(describeKeys(readPorkbunAccess(database, settings)).state).toBe('done');
  });

  it('stay as they were when the database cannot save the change, such as with a full disk', async () => {
    await save();
    database.$client.exec(
      "create trigger full_disk before insert on event begin select raise(abort, 'database or disk is full'); end",
    );
    // Another file would have other bytes, even with the same keys.
    const file = join(settings.FLEET_DATA_DIRECTORY, 'integrations', 'porkbun');
    const before = readFileSync(file);
    await expect(save()).rejects.toThrow();
    expect(() => removePorkbunKeys(database, settings, actor)).toThrow();
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(join(settings.FLEET_DATA_DIRECTORY, 'integrations'))).toEqual(['porkbun']);
  });

  it('cannot be opened with another secret key, and can be removed', async () => {
    await save();
    const other = { ...settings, FLEET_SECRET_KEY: 'b'.repeat(64) };
    expect(readPorkbunAccess(database, other)).toMatchObject({ state: 'unreadable', check: null });
    expect(removePorkbunKeys(database, settings, actor)).toEqual({ ok: true });
    expect(readPorkbunAccess(database, settings)).toMatchObject({ state: 'missing' });
  });
});
