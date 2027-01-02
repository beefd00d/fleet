import { readdirSync, readFileSync } from 'node:fs';
import { request as requestHttp } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../../src/server/database/connection';
import { databaseFileIn, webSocketFileIn } from '../../src/server/settings';
import { ownerLogin, signedHeaders, startFleet, type RunningFleet } from '../startFleet';

// The only addresses that answer without a sign-in. Adding one here needs a reason in docs/security.md.
const openRoutes = ['/healthz'];

const methods = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];
const refusedStatuses = [401, 403];
const notFound = 404;

/** Every route, from the route tree that Fleet was built with. */
function listRoutes(): string[] {
  const routeTree = readFileSync('src/routeTree.gen.ts', 'utf8');
  const byPath = /interface FileRoutesByFullPath \{\n([\s\S]*?)\n\}/.exec(routeTree)?.[1] ?? '';
  return [...byPath.matchAll(/^\s*'([^']+)':/gm)].map(([, path = '']) => path);
}

/** Every server function, from the list in the built server. */
function listServerFunctions(): string[] {
  const server = readFileSync('dist/server/server.js', 'utf8');
  return [...server.matchAll(/"([0-9a-f]{64})": \{\s*functionName:/g)].map(([, id = '']) => id);
}

/** Each call of `createServerFn` in the source, with the text up to its handler. */
function findServerFunctionDefinitions() {
  return readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file))
    .flatMap((file) =>
      readFileSync(join('src', file), 'utf8')
        .split(/\bcreateServerFn\(/)
        .slice(1)
        .map((definition) => ({ file, definition: definition.split('.handler(')[0] ?? '' })),
    );
}

const fillParameters = (path: string) => path.replaceAll(/\{-?\$\w*\}|\$\w*/g, 'example');

const routes = listRoutes();
const serverFunctions = listServerFunctions();

describe('every entrance', () => {
  let fleet: RunningFleet;
  beforeAll(async () => {
    fleet = await startFleet();
  });
  afterAll(() => fleet.stop());

  const request = (path: string, method: string, headers: Record<string, string> = {}) =>
    fetch(fleet.address + path, { method, headers, redirect: 'manual' });

  it('is on the lists', () => {
    expect(routes).toContain('/');
    expect(routes).toEqual(expect.arrayContaining(openRoutes));
    // One address for each route file. A layout without an address of its own needs a change here.
    const routeFiles = readdirSync('src/routes', { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.tsx?$/.test(file))
      .filter((file) => file !== '__root.tsx');
    expect(routes).toHaveLength(routeFiles.length);
    expect(serverFunctions.length).toBeGreaterThan(0);
    // When this fails, the way to find server functions no longer fits TanStack Start, and the tests below miss some.
    expect(serverFunctions).toHaveLength(findServerFunctionDefinitions().length);
  });

  it.each(findServerFunctionDefinitions())('checks the input of the server function in $file', ({ definition }) => {
    expect(definition).toMatch(/\.validator\(/);
  });

  const closedRoutes = routes.filter((route) => !openRoutes.includes(route)).map(fillParameters);
  const closedPaths = [...closedRoutes, '/there-is-no-such-page', '/_serverFn/unknown', '/healthz/', '/HEALTHZ'];
  describe.each(closedPaths)('the route %s', (path) => {
    it.each(methods)('refuses an unsigned %s', async (method) => {
      expect((await request(path, method)).status).toBe(401);
    });
  });

  it.each(methods.filter((method) => !['GET', 'HEAD'].includes(method)))(
    'refuses an unsigned %s of an open route',
    async (method) => {
      const headers = { 'Sec-Fetch-Site': 'same-origin' };
      for (const path of openRoutes) {
        expect((await request(path, method, headers)).status).toBe(401);
      }
    },
  );

  it('does not know a server function without a name', async () => {
    const response = await request('/_serverFn/', 'GET');
    expect(response.status).toBe(notFound);
    expect(await response.text()).toBe('');
  });

  it('sends an address with two slashes to the one with a single slash', async () => {
    const response = await request('//there-is-no-such-page', 'GET');
    expect(response.status).toBe(308);
    expect(response.headers.get('location')).toBe('/there-is-no-such-page');
    expect(await response.text()).toBe('');
  });

  describe.each(serverFunctions)('the server function %s', (id) => {
    const path = `/_serverFn/${id}`;
    const sameOrigin = { 'x-tsr-serverFn': 'true', 'Sec-Fetch-Site': 'same-origin' };

    it.each(methods)('refuses an unsigned %s', async (method) => {
      expect((await request(path, method, sameOrigin)).status).toBe(401);
    });

    it('refuses a login that is not allowed', async () => {
      const response = await request(path, 'GET', { ...sameOrigin, 'Tailscale-User-Login': 'other@example.dev' });
      expect(response.status).toBe(403);
    });

    it('refuses the owner when another site sends the request', async () => {
      const response = await request(path, 'GET', { ...signedHeaders, 'Sec-Fetch-Site': 'cross-site' });
      expect(response.status).toBe(403);
    });

    it('exists, so that the refusals above mean something', async () => {
      const statuses = await Promise.all(
        ['GET', 'POST'].map(async (method) => {
          const response = await request(path, method, { ...signedHeaders, ...sameOrigin });
          return response.status;
        }),
      );
      expect(statuses.every((status) => refusedStatuses.includes(status) || status === notFound)).toBe(false);
    });
  });

  it('says without a page that a file for the browser is gone', async () => {
    const response = await request('/assets/gone.js', 'GET', signedHeaders);
    expect(response.status).toBe(notFound);
    expect(await response.text()).toBe('');
  });

  it('answers the owner', async () => {
    const response = await request('/', 'GET', signedHeaders);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('No machines yet');
  });

  it.each([
    ['sent twice', `${ownerLogin}, ${ownerLogin}`],
    ['with another login first', `other@example.dev, ${ownerLogin}`],
    ['of a tagged device', 'tagged-devices'],
    ['that is empty', ''],
  ])('refuses a login header %s', async (_case, login) => {
    const response = await request('/', 'GET', { 'Tailscale-User-Login': login });
    expect(refusedStatuses).toContain(response.status);
  });

  it('refuses a login header with underscores', async () => {
    expect((await request('/', 'GET', { Tailscale_User_Login: ownerLogin })).status).toBe(401);
  });

  it('refuses a change that another site makes the browser send', async () => {
    const response = await request('/', 'POST', { ...signedHeaders, Origin: 'https://other.example.dev' });
    expect(response.status).toBe(403);
  });

  it('says without a sign-in only that it works', async () => {
    const response = await request('/healthz', 'GET');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok' });
  });

  describe('the file through which the worker asks', () => {
    const askThroughFile = (path: string, method: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
        const socketPath = webSocketFileIn(fleet.dataDirectory);
        const asked = requestHttp({ socketPath, path, method, headers, agent: false }, (response) => {
          let text = '';
          response.on('data', (part: Buffer) => (text += part.toString()));
          response.on('end', () => resolve({ status: response.statusCode, text }));
        });
        asked.once('error', reject);
        asked.end();
      });
    const forged = { ...signedHeaders, 'X-Forwarded-For': '127.0.0.1', 'Sec-Fetch-Site': 'same-origin' };

    it('says whether Fleet works', async () => {
      expect(await askThroughFile('/healthz', 'GET')).toEqual({ status: 200, text: '{"status":"ok"}' });
    });

    it('passes on nothing else, also with the login of the owner', async () => {
      const [asset = ''] = readdirSync('dist/client/assets');
      const addresses = [
        ...closedPaths,
        '/healthz?x=1',
        '//healthz',
        `/assets/${asset}`,
        `/_serverFn/${serverFunctions[0]}`,
      ];
      const requests = [
        ...addresses.flatMap((path) => methods.map((method) => [path, method] as const)),
        ...methods.filter((method) => method !== 'GET').map((method) => ['/healthz', method] as const),
      ];
      for (const [path, method] of requests) {
        expect(await askThroughFile(path, method, forged), `${method} ${path}`).toEqual({ status: notFound, text: '' });
      }
    });
  });

  it('cannot be shown in a frame of another site', async () => {
    const response = await request('/', 'GET', signedHeaders);
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
  });

  it('writes no login to the log', () => {
    expect(fleet.output()).not.toContain('example.dev');
  });
});

describe('a server function that fails', () => {
  it('writes the reason to the log and does not send it to the browser', async () => {
    const fleet = await startFleet();
    try {
      const database = openDatabase(databaseFileIn(fleet.dataDirectory));
      database.$client.exec('alter table machine rename to moved');
      database.$client.close();
      const page = await fetch(fleet.address, { headers: signedHeaders });
      expect(page.status).toBe(500);
      const text = await page.text();
      expect(text).toContain('This page could not be loaded');
      expect(text).not.toContain('no such table');
      expect(fleet.output()).toMatch(/A server function failed.*no such table/);
    } finally {
      await fleet.stop();
    }
  });
});

describe('a request that did not come through Tailscale Serve', () => {
  it('is refused, also with the login of the owner', async () => {
    // Fleet trusts another address than the one the test connects from.
    const fleet = await startFleet({ FLEET_TRUSTED_PROXIES: '192.0.2.1' });
    try {
      const attempts = [
        signedHeaders,
        { ...signedHeaders, 'X-Forwarded-For': '192.0.2.1' },
        { ...signedHeaders, Forwarded: 'for=192.0.2.1', 'X-Real-IP': '192.0.2.1' },
      ];
      for (const headers of attempts) {
        expect((await fetch(fleet.address, { headers })).status).toBe(401);
      }
      expect((await fetch(`${fleet.address}/healthz`)).status).toBe(200);
    } finally {
      await fleet.stop();
    }
  });
});

describe('the development login', () => {
  it('stops the start in production', async () => {
    await expect(startFleet({ FLEET_DEVELOPMENT_LOGIN: ownerLogin })).rejects.toThrow(/FLEET_DEVELOPMENT_LOGIN/);
  });

  it('stops the start when NODE_ENV is missing', async () => {
    await expect(startFleet({ FLEET_DEVELOPMENT_LOGIN: ownerLogin, NODE_ENV: '' })).rejects.toThrow(
      /FLEET_DEVELOPMENT_LOGIN/,
    );
  });

  it('signs in without a header outside production', async () => {
    const fleet = await startFleet({ FLEET_DEVELOPMENT_LOGIN: ownerLogin, NODE_ENV: 'test' });
    try {
      expect((await fetch(fleet.address)).status).toBe(200);
    } finally {
      await fleet.stop();
    }
  });
});
