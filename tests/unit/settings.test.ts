import { describe, expect, it } from 'vitest';
import { parseWebSettings, parseWorkerSettings } from '../../src/server/settings';

const owner = 'alex@example.dev';
const required = { FLEET_OWNER_LOGINS: owner };

describe('parseWebSettings', () => {
  it('is strict and local by default', () => {
    expect(parseWebSettings(required)).toMatchObject({
      NODE_ENV: 'production',
      FLEET_HOST: '127.0.0.1',
      FLEET_TRUSTED_PROXIES: ['127.0.0.1', '::1'],
    });
  });

  it('reads several logins', () => {
    const settings = parseWebSettings({ FLEET_OWNER_LOGINS: ` Alex@example.dev, sam@github ` });
    expect(settings.FLEET_OWNER_LOGINS).toEqual([owner, 'sam@github']);
  });

  it.each([undefined, '', ' ', ',', 'tagged-devices', 'alex example'])('refuses the logins "%s"', (logins) => {
    expect(() => parseWebSettings({ FLEET_OWNER_LOGINS: logins })).toThrow(/FLEET_OWNER_LOGINS/);
  });

  it.each([undefined, '', 'production'])('refuses a development login when NODE_ENV is "%s"', (NODE_ENV) => {
    expect(() => parseWebSettings({ ...required, NODE_ENV, FLEET_DEVELOPMENT_LOGIN: owner })).toThrow(
      /FLEET_DEVELOPMENT_LOGIN/,
    );
  });

  it.each(['development', 'test'])('accepts a development login when NODE_ENV is %s', (NODE_ENV) => {
    expect(parseWebSettings({ ...required, NODE_ENV, FLEET_DEVELOPMENT_LOGIN: owner })).toMatchObject({
      FLEET_DEVELOPMENT_LOGIN: owner,
    });
  });

  it('names what is wrong and never repeats a value', () => {
    const parse = () => parseWebSettings({ ...required, FLEET_PORT: 'hunter2', FLEET_TRUSTED_PROXIES: 'hunter2' });
    expect(parse).toThrow(/FLEET_PORT.*FLEET_TRUSTED_PROXIES/);
    expect(parse).not.toThrow(/hunter2/);
  });
});

describe('parseWorkerSettings', () => {
  it('needs nothing', () => {
    expect(parseWorkerSettings({})).toMatchObject({ FLEET_DATA_DIRECTORY: '.data' });
  });
});
