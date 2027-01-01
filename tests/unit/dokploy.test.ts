import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { dokployReadAccess, dokploySetupAccess, readDokployPlace } from '../../src/server/dokploy/dokployAccess';
import { changeDokploy, connectToDokploy, DokployError } from '../../src/server/integrations/dokploy';
import { addMissingSchedules, runScheduledTask } from '../../src/server/schedules/schedules';
import { dokployAnswers, startFakeDokploy, type FakeDokploy } from '../fakeDokploy';
import { createDatabase, createTemporaryDirectory } from '../testDatabase';

const { signal } = new AbortController();
const noPauses: number[] = [];
const secretKey = 'a'.repeat(64);
const application = dokployAnswers.readKey['application.one'];
const compose = dokployAnswers.readKey['compose.one'];
const postgres = dokployAnswers.readKey['postgres.one'];
const [copper] = dokployAnswers.readKey['server.withSSHKey'];

let dokploy: FakeDokploy;
beforeEach(async () => {
  dokploy = await startFakeDokploy();
  onTestFinished(() => dokploy.stop());
});
const look = (pauses = noPauses) => connectToDokploy(dokploy.readAccess, signal, pauses);
const change = () => changeDokploy(dokploy.setupAccess, signal);

describe('what Fleet reads from Dokploy', () => {
  it('has every service with its project and the server it is on', async () => {
    const { services, unreadable } = await look().listServices();
    expect(unreadable).toBe(0);
    expect(
      services.map(({ kind, name, project, environment }) => [kind, name, project.name, environment.name]),
    ).toEqual([
      ['application', 'web', 'shop', 'production'],
      ['compose', 'tools', 'shop', 'production'],
      ['postgres', 'store', 'shop', 'production'],
    ]);
    expect(await look().listServers()).toEqual({
      servers: [{ serverId: copper?.serverId, name: 'copper', ipAddress: '100.64.0.7' }],
      unreadable: 0,
    });
    const places = await Promise.all(services.map((service) => look().readPlace(service)));
    expect(places).toEqual([
      {
        appName: application.appName,
        serverId: copper?.serverId,
        domains: [{ host: 'shop.example.dev', https: true, certificateType: 'none' }],
        unreadable: 0,
        lastDeployedAt: application.deployments[0]?.finishedAt,
      },
      {
        appName: compose.appName,
        serverId: copper?.serverId,
        domains: [],
        unreadable: 0,
        lastDeployedAt: compose.deployments[0]?.finishedAt,
      },
      { appName: postgres.appName, serverId: null, domains: [], unreadable: 0, lastDeployedAt: null },
    ]);
  });

  it('keeps the other services when Fleet cannot read one, and says so', async () => {
    const [project] = structuredClone(dokployAnswers.readKey['project.all']);
    const services = project?.environments[0];
    dokploy.answerWith('project.all', [
      { ...project, environments: [{ ...services, compose: [{ composeId: '../other' }], redis: 'none' }] },
      'nothing',
    ]);
    const answer = await look().listServices();
    expect(answer.services.map(({ kind }) => kind)).toEqual(['application', 'postgres']);
    expect(answer.unreadable).toBe(3);
  });

  it('never takes a list that is missing for an empty one', async () => {
    const [project] = structuredClone(dokployAnswers.readKey['project.all']);
    const environment: Record<string, unknown> = { ...project?.environments[0] };
    delete environment.compose;
    delete environment.libsql;
    dokploy.answerWith('project.all', [{ ...project, environments: [environment] }]);
    expect((await look().listServices()).unreadable).toBe(1);
    dokploy.answerWith('application.one', { ...application, domains: undefined });
    await expect(look().readPlace({ kind: 'application', id: 'web' })).rejects.toThrow('at domains');
  });

  it('is refused when it has more rows or bytes than Fleet can hold', async () => {
    const tooLong = 'The answer of Dokploy is too long for Fleet';
    for (const rows of [10_001, 1_000_000]) {
      const items = `[${'{},'.repeat(rows - 1)}{}]`;
      dokploy.answerWith('server.withSSHKey', items);
      await expect(look().listServers()).rejects.toThrow(tooLong);
      const environment = `{"environmentId":"e","name":"e","redis":${items}}`;
      dokploy.answerWith('project.all', `[{"projectId":"p","name":"p","environments":[${environment}]}]`);
      await expect(look().listServices()).rejects.toThrow(tooLong);
      dokploy.answerWith('server.all', items);
      await expect(change().listServers()).rejects.toThrow(tooLong);
    }
  });

  it('has no domain that could become another link', async () => {
    const hosts = ['javascript:alert(1)', 'a.example.dev/x', 'b.example.dev\u202e', '*.example.dev'];
    const domains = hosts.map((host) => ({ host, https: true, certificateType: 'none' }));
    dokploy.answerWith('application.one', { ...application, domains });
    const place = await look().readPlace({ kind: 'application', id: 'web' });
    expect([place.domains.map(({ host }) => host), place.unreadable]).toEqual([['*.example.dev'], 3]);
  });

  it('never takes a service without a server for one on the central machine', async () => {
    const { serverId: _serverId, ...rest } = application;
    dokploy.answerWith('application.one', rest);
    await expect(look().readPlace({ kind: 'application', id: 'web' })).rejects.toThrow(
      'Dokploy gave an answer that Fleet does not know, at serverId',
    );
  });

  it('tells a service that is gone from a Dokploy that is away', async () => {
    const gone = await look()
      .readPlace({ kind: 'redis', id: 'none' })
      .catch((error: unknown) => error);
    expect(gone).toMatchObject({ isGone: true, wasRefused: true });
    dokploy.stop();
    const away = await look()
      .readPlace({ kind: 'redis', id: 'none' })
      .catch((error: unknown) => error);
    expect(away).toMatchObject({ isGone: false, wasRefused: false, message: 'Dokploy cannot be reached' });
  });

  it('knows which key can change something', async () => {
    expect(await look().canChange()).toBe(false);
    expect(await connectToDokploy(dokploy.setupAccess, signal, noPauses).canChange()).toBe(true);
    // Both are refused, so no project was made.
    const tries = dokploy.requests.filter(({ path }) => path === 'project.create');
    expect(tries.map(({ body }) => body)).toEqual([{}, {}]);
    const wrong = connectToDokploy({ ...dokploy.readAccess, key: 'not-a-key-of-dokploy' }, signal, noPauses);
    await expect(wrong.canChange()).rejects.toThrow('Dokploy does not accept the key of Fleet for this');
  });

  it('is asked for again when Dokploy is busy, and not when it refuses', async () => {
    let asked = 0;
    dokploy.answers.set('project.all', (response) => {
      asked += 1;
      return asked === 1 ? response.writeHead(503).end() : response.end('[]');
    });
    expect(await look([1, 1]).listServices()).toEqual({ services: [], unreadable: 0 });
    expect(asked).toBe(2);
    dokploy.answers.set('project.all', (response) => response.writeHead(400).end());
    dokploy.requests.length = 0;
    await expect(look([1, 1]).listServices()).rejects.toThrow('Dokploy answered with HTTP 400');
    expect(dokploy.requests).toHaveLength(1);
  });
});

describe('what Fleet changes in Dokploy', () => {
  it('is never sent twice, because the first can have worked', async () => {
    dokploy.answers.set('compose.deploy', (response) => response.destroy());
    await expect(change().deployCompose('compose-1')).rejects.toThrow('Dokploy cannot be reached');
    expect(dokploy.requests.map(({ path }) => path)).toEqual(['compose.deploy']);
  });

  it('only counts when Dokploy itself answers', async () => {
    dokploy.answerWith('compose.deploy', '<html>Sign in</html>');
    await expect(change().deployCompose('compose-1')).rejects.toThrow('an answer that Fleet does not know');
  });

  it('is found again by a job that was cut off', async () => {
    const project = { projectId: 'p', name: 'Fleet', environments: [{ environmentId: 'e', name: 'production' }] };
    dokploy.answerWith('project.all', [project]);
    expect(await change().listProjects()).toEqual([project]);
    const [deployment] = compose.deployments;
    expect(await change().listDeployments('tools')).toEqual([
      { deploymentId: deployment?.deploymentId, status: 'done', finishedAt: deployment?.finishedAt },
    ]);
  });

  it('goes on in Dokploy when a setup takes longer than Fleet waits', async () => {
    dokploy.answerWith('server.setup', true);
    expect(await change().setUpServer('server-1')).toBe('ended');
    const late = AbortSignal.abort(new DOMException('late', 'TimeoutError'));
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(late);
    onTestFinished(() => timeout.mockRestore());
    expect(await change().setUpServer('server-1')).toBe('still running');
    dokploy.answers.set('server.setup', (response) => response.destroy());
    await expect(change().setUpServer('server-1')).rejects.toThrow('Dokploy cannot be reached');
  });

  it('adds a server without the cleanup that deletes images', async () => {
    dokploy.answerWith('server.create', dokployAnswers.setupKey['server.withSSHKey'][0]);
    const wanted = { name: 'copper', address: '100.64.0.7', port: 5822, username: 'admin', sshKeyId: 'key-1' };
    expect(await change().createServer(wanted)).toMatchObject({ name: 'copper', ipAddress: '100.64.0.7' });
    expect(dokploy.requests[0]?.body).toMatchObject({
      ipAddress: '100.64.0.7',
      port: 5822,
      enableDockerCleanup: false,
      serverType: 'deploy',
    });
  });

  it('names what is missing on a server', async () => {
    const ready = {
      docker: { enabled: true },
      traefik: { enabled: true },
      isDokployNetworkInstalled: true,
      isSwarmInstalled: true,
      isMainDirectoryInstalled: true,
      privilegeMode: 'sudo',
    };
    dokploy.answerWith('server.validate', ready);
    expect(await change().findServerProblems('server-1')).toEqual([]);
    dokploy.answerWith('server.validate', { ...ready, traefik: { enabled: false }, privilegeMode: 'none' });
    expect(await change().findServerProblems('server-1')).toEqual(['Traefik', 'sudo without a password']);
  });
});

describe('a secret in an answer of Dokploy', () => {
  // Short, because the error of `JSON.parse` repeats only the first 10 characters.
  const mark = 'S3CR3T';
  /** In every field that is no name, number or ID, also in those that Dokploy does not have today. */
  function fillWithSecrets(value: unknown, field = ''): unknown {
    if (Array.isArray(value)) return value.map((item) => fillWithSecrets(item));
    if (typeof value === 'object' && value !== null) {
      const filled = Object.entries(value).map(([name, item]) => [name, fillWithSecrets(item, name)]);
      return { ...Object.fromEntries(filled), newField: mark, [mark]: mark };
    }
    const isKept =
      /Id$|^(appName|name|host|https|certificateType|ipAddress|username|serverType|publicKey|\w*Status)$/.test(field);
    return isKept || typeof value === 'number' || typeof value === 'boolean' ? value : mark;
  }
  const replaceValues = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(replaceValues);
    if (typeof value !== 'object' || value === null) return `${mark} /`;
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, replaceValues(item)]));
  };
  const full = dokployAnswers.setupKey;
  const calls: [string, unknown, () => Promise<unknown>][] = [
    ['server.withSSHKey', full['server.withSSHKey'], () => look().listServers()],
    ['project.all', full['project.all'], () => look().listServices()],
    ['application.one', full['application.one'], () => look().readPlace({ kind: 'application', id: 'web' })],
    ['compose.one', full['compose.one'], () => look().readPlace({ kind: 'compose', id: 'tools' })],
    ['postgres.one', full['postgres.one'], () => look().readPlace({ kind: 'postgres', id: 'store' })],
    ['project.create', { message: mark }, () => look().canChange()],
    ['user.get', { organizationId: 'o', user: { email: mark } }, () => change().createSshKey('fleet')],
    ['sshKey.generate', { privateKey: mark, publicKey: 'ssh-ed25519 AAAA' }, () => change().createSshKey('fleet')],
    [
      'sshKey.create',
      { sshKeyId: 'k', name: 'fleet', publicKey: 'ssh-ed25519 AAAA', privateKey: mark },
      () => change().createSshKey('fleet'),
    ],
    ['server.all', full['server.withSSHKey'], () => change().listServers()],
    ['project.all', full['project.all'], () => change().listProjects()],
    ['compose.one', full['compose.one'], () => change().listDeployments('tools')],
    [
      'sshKey.all',
      [{ sshKeyId: 'key-1', name: 'fleet', publicKey: 'ssh-ed25519 AAAA', privateKey: mark }],
      () => change().listSshKeys(),
    ],
    [
      'server.create',
      full['server.withSSHKey'][0],
      () =>
        change().createServer({
          name: 'copper',
          address: '100.64.0.7',
          port: 5822,
          username: 'admin',
          sshKeyId: 'key-1',
        }),
    ],
    [
      'server.update',
      full['server.withSSHKey'][0],
      async () => {
        const [server] = await change().listServers();
        if (!server) throw new Error('There is no server');
        return change().changeServer(server, { address: '100.64.0.8' });
      },
    ],
    ['server.setup', { log: mark }, () => change().setUpServer('server-1')],
    ['server.validate', { docker: { enabled: true, version: mark } }, () => change().findServerProblems('server-1')],
    [
      'project.create',
      { project: { projectId: 'p', env: mark }, environment: { environmentId: 'e', env: mark } },
      () => change().createProject('shop'),
    ],
    [
      'compose.create',
      full['compose.one'],
      () => change().createCompose({ name: 'tools', appName: 'tools', environmentId: 'e', serverId: null }),
    ],
    ['compose.update', full['compose.one'], () => change().saveComposeFile('c', `services: {} # ${mark}`)],
    ['compose.deploy', { message: mark }, () => change().deployCompose('c')],
    ['compose.stop', full['compose.one'], () => change().stopCompose('c')],
    ['compose.start', full['compose.one'], () => change().startCompose('c')],
  ];
  const broken: [string, (path: string, answer: unknown) => void][] = [
    ['is complete', (path, answer) => dokploy.answerWith(path, answer)],
    ['is no JSON', (path) => dokploy.answerWith(path, `${mark} {"env":"${mark}"`)],
    ['is another kind', (path) => dokploy.answerWith(path, { [mark]: [mark], project: mark, docker: mark })],
    ['is a text', (path) => dokploy.answerWith(path, JSON.stringify(mark))],
    [
      'has the secret where a name belongs',
      (path) =>
        dokploy.answerWith(path, [
          { serverId: `${mark} !`, projectId: { mark }, sshKeyId: [mark], environments: mark },
        ]),
    ],
    ['has the secret in the place of every value', (path, answer) => dokploy.answerWith(path, replaceValues(answer))],
    [
      'is a refusal',
      (path) => dokploy.answers.set(path, (response) => response.writeHead(400, mark, { 'x-error': mark }).end(mark)),
    ],
    [
      'is an error of Dokploy',
      (path) => dokploy.answers.set(path, (response) => response.writeHead(500).end(`{"message":"${mark}"}`)),
    ],
    [
      'points to another address',
      (path) =>
        dokploy.answers.set(path, (response) =>
          response.writeHead(302, { location: `http://127.0.0.1:1/${mark}` }).end(),
        ),
    ],
    [
      'is cut off',
      (path, answer) =>
        dokploy.answers.set(path, (response) => {
          response.writeHead(200, { 'content-length': 1_000_000 }).write(JSON.stringify(answer));
          setTimeout(() => response.destroy(), 10);
        }),
    ],
  ];

  /** With hidden fields, causes and stacks, as a crash would show them. */
  const show = (value: unknown) =>
    `${inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null })}${JSON.stringify(value)}`;

  it.each(broken)('is nowhere in what Fleet returns, logs, throws and saves when the answer %s', async (_, prepare) => {
    const printed: string[] = [];
    for (const stream of [process.stdout, process.stderr]) {
      const write = vi.spyOn(stream, 'write').mockImplementation((chunk) => Boolean(printed.push(String(chunk))));
      onTestFinished(() => write.mockRestore());
    }
    const directory = createTemporaryDirectory();
    const database = await createDatabase(directory);
    addMissingSchedules(database);
    for (const [path, answer, call] of calls) {
      dokploy.answers.clear();
      dokploy.answerWith('user.get', { organizationId: 'organization-1' });
      dokploy.answerWith('sshKey.generate', { privateKey: mark, publicKey: 'ssh-ed25519 AAAA' });
      prepare(path, fillWithSecrets(answer));
      const outcome = await call().catch((error: unknown) => {
        expect(error, path).toBeInstanceOf(DokployError);
        expect((error as Error).cause, path).toBeUndefined();
        return error;
      });
      expect(show(outcome), path).not.toContain(mark);
      // What fails in a scheduled task is saved and logged.
      await runScheduledTask(
        database,
        { taskKey: 'dokploy_read', dueAt: new Date() },
        async () => {
          await call();
        },
        signal,
      ).catch(() => undefined);
    }
    expect(dokploy.requests.length).toBeGreaterThanOrEqual(calls.length * 2);
    expect(printed.join('')).not.toContain(mark);
    database.$client.pragma('wal_checkpoint(TRUNCATE)');
    expect(readFileSync(join(directory, 'fleet.sqlite')).includes(mark)).toBe(false);
  });

  it('that Dokploy made for a new SSH key goes back to Dokploy and nowhere else', async () => {
    dokploy.answerWith('user.get', { organizationId: 'organization-1', user: { email: mark } });
    dokploy.answerWith('sshKey.generate', { privateKey: mark, publicKey: 'ssh-ed25519 AAAA' });
    dokploy.answers.set('sshKey.create', (response, body) =>
      response.end(JSON.stringify({ ...(body as object), sshKeyId: 'key-1' })),
    );
    const created = await change().createSshKey('fleet');
    expect(created).toEqual({ sshKeyId: 'key-1', name: 'fleet', publicKey: 'ssh-ed25519 AAAA' });
    expect(dokploy.requests.at(-1)?.body).toMatchObject({ privateKey: mark });
    dokploy.answers.set('sshKey.create', (response, body) => response.writeHead(400).end(JSON.stringify(body)));
    const failure = await change()
      .createSshKey('fleet')
      .catch((error: unknown) => error);
    expect(show(failure)).not.toContain(mark);
  });
});

describe('the access to Dokploy', () => {
  const settingsIn = (directory: string, key = secretKey) => ({
    FLEET_DATA_DIRECTORY: directory,
    FLEET_SECRET_KEY: key,
  });

  it('is in two files that only the key of Fleet opens, and that cannot take the place of each other', () => {
    const directory = createTemporaryDirectory();
    const settings = settingsIn(directory);
    expect(dokployReadAccess.read(settings)).toEqual({ state: 'missing' });
    expect(dokployReadAccess.save(settings, dokploy.readAccess)).toEqual({ ok: true });
    expect(dokploySetupAccess.save(settings, dokploy.setupAccess)).toEqual({ ok: true });
    expect(dokployReadAccess.read(settings)).toEqual({ state: 'set', access: dokploy.readAccess });
    expect(dokploySetupAccess.read(settings)).toEqual({ state: 'set', access: dokploy.setupAccess });
    const [readFile, setupFile] = ['dokploy-read', 'dokploy-setup'].map((name) =>
      join(directory, 'integrations', name),
    );
    for (const file of [readFile, setupFile]) {
      expect(readFileSync(String(file)).includes(dokploy.setupAccess.key)).toBe(false);
      expect(statSync(String(file)).mode & 0o077).toBe(0);
    }
    expect(dokployReadAccess.read(settingsIn(directory, 'b'.repeat(64)))).toEqual({ state: 'unreadable' });
    writeFileSync(String(readFile), readFileSync(String(setupFile)));
    expect(dokployReadAccess.read(settings)).toEqual({ state: 'unreadable' });
    dokploySetupAccess.remove(settings);
    expect(dokploySetupAccess.read(settings)).toEqual({ state: 'missing' });
  });

  it('is offered by the installer', () => {
    const directory = createTemporaryDirectory();
    expect(readDokployPlace({ FLEET_HOST_DIRECTORY: directory })).toBeNull();
    mkdirSync(join(directory, 'status'));
    const place = { address: 'http://172.30.0.1:3000', panelAddress: 'https://harbor.example.ts.net:8444' };
    writeFileSync(join(directory, 'status', 'dokploy.json'), JSON.stringify(place));
    expect(readDokployPlace({ FLEET_HOST_DIRECTORY: directory })).toEqual(place);
    writeFileSync(join(directory, 'status', 'dokploy.json'), '{"address":"file:///etc"}');
    expect(readDokployPlace({ FLEET_HOST_DIRECTORY: directory })).toBeNull();
  });
});
