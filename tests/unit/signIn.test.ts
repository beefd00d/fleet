import { describe, expect, it } from 'vitest';
import { identifyRequest, refusalResponse } from '../../src/server/signIn/identifyRequest';
import { resolveTrustedProxies } from '../../src/server/signIn/trustedProxies';

const owner = 'alex@example.dev';
const serve = '127.0.0.1';
const settings = { FLEET_OWNER_LOGINS: [owner], FLEET_DEVELOPMENT_LOGIN: undefined };
const trusted = new Set([serve]);

const identify = (login: string | undefined, peerAddress: string | undefined = serve, changes = {}) =>
  identifyRequest(
    { headers: new Headers(login === undefined ? {} : { 'Tailscale-User-Login': login }), peerAddress },
    { ...settings, ...changes },
    trusted,
  );

describe('identifyRequest', () => {
  it('accepts the owner, whatever the case of the letters', () => {
    expect(identify(owner)).toEqual({ user: { login: owner } });
    expect(identify('Alex@Example.dev')).toEqual({ user: { login: owner } });
  });

  it('refuses a request without a login, which is how a tagged device looks', () => {
    expect(identify(undefined)).toEqual({ refused: 'no_identity' });
    expect(identify('')).toEqual({ refused: 'no_identity' });
  });

  it.each(['other@example.dev', 'tagged-devices', `${owner}, ${owner}`, `${owner}.example.dev`, 'alex'])(
    'refuses the login %s',
    (login) => {
      expect(identify(login)).toEqual({ refused: 'login_not_allowed' });
    },
  );

  it.each(['172.18.0.5', '192.0.2.1', '::1', ''])('refuses the owner from the address "%s"', (peerAddress) => {
    expect(identify(owner, peerAddress)).toEqual({ refused: 'untrusted_proxy' });
  });

  it('refuses when the address is not known', () => {
    expect(identifyRequest({ headers: new Headers(), peerAddress: undefined }, settings, trusted)).toEqual({
      refused: 'untrusted_proxy',
    });
  });

  describe('with a development login', () => {
    const development = { FLEET_DEVELOPMENT_LOGIN: owner };

    it('uses it only when there is no header', () => {
      expect(identify(undefined, serve, development)).toEqual({ user: { login: owner } });
      expect(identify('other@example.dev', serve, development)).toEqual({ refused: 'login_not_allowed' });
    });

    it('still refuses other addresses, and a login that is not allowed', () => {
      expect(identify(undefined, '192.0.2.1', development)).toEqual({ refused: 'untrusted_proxy' });
      expect(identify(undefined, serve, { FLEET_DEVELOPMENT_LOGIN: 'other@example.dev' })).toEqual({
        refused: 'login_not_allowed',
      });
    });
  });
});

describe('refusalResponse', () => {
  it('does not repeat the login', async () => {
    const response = refusalResponse('login_not_allowed');
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('@');
  });
});

describe('resolveTrustedProxies', () => {
  const routeTable = [
    'Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT',
    'eth0\t000012AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0',
    'eth0\t00000000\t010012AC\t0003\t0\t0\t0\t00000000\t0\t0\t0',
  ].join('\n');

  it('replaces "gateway" with the default router of the container', () => {
    expect(resolveTrustedProxies(['gateway', '::1'], () => routeTable)).toEqual(new Set(['172.18.0.1', '::1']));
  });

  it('stops when there is none, instead of trusting nobody without a word', () => {
    const noDefault = routeTable.split('\n').slice(0, 2).join('\n');
    expect(() => resolveTrustedProxies(['gateway'], () => noDefault)).toThrow(/no default route/);
  });

  it('does not read the routes without the word', () => {
    const read = () => {
      throw new Error('Read');
    };
    expect(resolveTrustedProxies(['127.0.0.1'], read)).toEqual(new Set(['127.0.0.1']));
  });
});
