import { runInThisContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { getWebSettings, parseWebSettings, parseWorkerSettings } from '../../src/server/settings';
import { readContainerEnvironment } from '../containerEnvironment';

const web = readContainerEnvironment('web');
const worker = readContainerEnvironment('worker');
const listMissing = (from: object, other: object) => Object.keys(other).filter((name) => !(name in from));

describe('the variables of the containers', () => {
  it('are enough for the settings of each process', () => {
    expect(parseWebSettings(web)).toMatchObject({ FLEET_OWNER_LOGINS: ['owner@example.dev'] });
    expect(parseWorkerSettings(worker)).toMatchObject({ FLEET_HOST_DIRECTORY: '/host' });
  });

  it('differ only as docs/architecture.md says', () => {
    expect(listMissing(worker, web)).toEqual([
      'FLEET_HOST',
      'FLEET_PORT',
      'FLEET_TRUSTED_PROXIES',
      'FLEET_OWNER_LOGINS',
      'FLEET_CENTRAL_NAME',
      'FLEET_CENTRAL_LOCATION',
    ]);
    expect(listMissing(web, worker)).toEqual(['FLEET_LOCATION_DATABASE_ADDRESS', 'ANSIBLE_COLLECTIONS_PATH', 'PATH']);
  });

  it('are those of the process whose code asks, in every unit test', () => {
    const callFrom = (file: string) =>
      (runInThisContext('(read) => read()', { filename: file }) as (read: () => unknown) => unknown)(getWebSettings);
    expect(callFrom('/fleet/src/web/example.ts')).toMatchObject({ FLEET_OWNER_LOGINS: ['owner@example.dev'] });
    expect(() => callFrom('/fleet/src/worker/example.ts')).toThrow(/FLEET_OWNER_LOGINS/);
  });
});
