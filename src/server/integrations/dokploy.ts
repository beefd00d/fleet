import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { DokployAccess } from '../../shared';
import { readLimitedText, TooLongError } from './limitedText';

// The only code that talks to Dokploy. Its answers can have environment variables, passwords and private keys in them, so an answer
// never leaves this file: only the fields of the schemas below do, and every error is a sentence from here, without its cause.

const answerMilliseconds = 10_000;
/** `server.setup` answers when it is done. Below the 5 minutes after which `fetch` gives up by itself. */
const setupMilliseconds = 4 * 60_000;
const retryPausesMilliseconds = [1000, 4000];
/** `project.all` has about 200 bytes for each service. */
const mostBytes = 2 * 1024 * 1024;
/** Small rows cost far more time and memory than their bytes say. */
const mostRows = 10_000;
const longestText = 200;

const badRequestStatus = 400;
const unauthorizedStatus = 401;
const forbiddenStatus = 403;
const notFoundStatus = 404;
const temporaryStatuses: readonly number[] = [408, 429];
const firstServerErrorStatus = 500;

/** The message is a sentence for the owner, without secrets and without anything that Dokploy said. */
export class DokployError extends Error {
  constructor(
    message: string,
    /** Null when there was no answer that Fleet can use. */
    readonly status: number | null = null,
  ) {
    super(message);
  }

  /** False when Dokploy is away or busy, which says nothing about the key. */
  get wasRefused() {
    return this.status !== null && this.status < firstServerErrorStatus && !temporaryStatuses.includes(this.status);
  }

  get isGone() {
    return this.status === notFoundStatus;
  }
}

const tooLong = () => new DokployError('The answer of Dokploy is too long for Fleet');

/** Dokploy did not answer in time, so nobody knows whether it did what was asked. */
class NoAnswerInTimeError extends DokployError {}

const shownText = z.string().transform((text) => text.replace(/\p{C}/gu, '').slice(0, longestText));
/** Dokploy makes them with `nanoid`. They go into addresses and messages, so nothing else counts as one. */
const dokployId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** Without signs that could make another link or command of it. */
const addressText = z.string().regex(/^[A-Za-z0-9.:-]{1,253}$/);
/** As Docker and Dokploy allow it. Names of containers and projects are made from it. */
const appName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/);

const serverSchema = z.object({ serverId: dokployId, name: shownText, ipAddress: addressText });
/** What a read-only key sees of a server. */
export type ListedServer = z.infer<typeof serverSchema>;
/** What only the key for setups can see. */
const wholeServerSchema = serverSchema.extend({
  port: z.number().int(),
  username: shownText,
  sshKeyId: dokployId.nullable(),
  serverType: shownText,
  enableDockerCleanup: z.boolean(),
});
export type DokployServer = z.infer<typeof wholeServerSchema>;

/** Where `project.all` lists each kind of service, and what its ID is called there. */
const serviceLists = {
  application: { list: 'applications', idField: 'applicationId', statusField: 'applicationStatus' },
  compose: { list: 'compose', idField: 'composeId', statusField: 'composeStatus' },
  postgres: { list: 'postgres', idField: 'postgresId', statusField: 'applicationStatus' },
  mysql: { list: 'mysql', idField: 'mysqlId', statusField: 'applicationStatus' },
  mariadb: { list: 'mariadb', idField: 'mariadbId', statusField: 'applicationStatus' },
  mongo: { list: 'mongo', idField: 'mongoId', statusField: 'applicationStatus' },
  redis: { list: 'redis', idField: 'redisId', statusField: 'applicationStatus' },
  libsql: { list: 'libsql', idField: 'libsqlId', statusField: 'applicationStatus' },
} as const;
export type DokployServiceKind = keyof typeof serviceLists;
const serviceKinds = Object.keys(serviceLists) as DokployServiceKind[];

export interface DokployService {
  kind: DokployServiceKind;
  id: string;
  name: string;
  /** Of the last deployment, such as `done` or `error`. It does not say whether the service runs. */
  deployStatus: string;
  project: { id: string; name: string };
  environment: { id: string; name: string };
}

const projectSchema = z.object({ projectId: dokployId, name: shownText, environments: z.array(z.unknown()) });
const projectEnvironmentSchema = z.object({ environmentId: dokployId, name: shownText });
const environmentSchema = z.looseObject(projectEnvironmentSchema.shape);

const domainSchema = z.object({
  host: z.string().regex(/^(\*\.)?[\p{L}\p{N}._-]{1,253}$/u),
  https: z.boolean(),
  certificateType: shownText,
});
export type DokployDomain = z.infer<typeof domainSchema>;
const databaseSchema = z.object({
  appName,
  // Must be there: a missing one would put the service on the central machine.
  serverId: dokployId.nullable(),
});
const placeSchema = databaseSchema.extend({
  domains: z.array(z.unknown()),
  deployments: z.array(z.unknown()),
});
const deploymentSchema = z.object({
  deploymentId: dokployId,
  /** `running`, `done` or `error`. */
  status: shownText,
  finishedAt: z.iso.datetime().nullable(),
});
export type DokployDeployment = z.infer<typeof deploymentSchema>;

export interface DokployServicePlace {
  appName: string;
  /** Null for Dokploy's own server, which is the central machine. */
  serverId: string | null;
  domains: DokployDomain[];
  /** Domains that Fleet could not read. */
  unreadable: number;
  /** When the last deployment ended that worked. Null for a database, of which Dokploy does not say it. */
  lastDeployedAt: string | null;
}

const toolSchema = z.object({ enabled: z.boolean() });
const validationSchema = z.object({
  docker: toolSchema,
  traefik: toolSchema,
  isDokployNetworkInstalled: z.boolean(),
  isSwarmInstalled: z.boolean(),
  isMainDirectoryInstalled: z.boolean(),
  privilegeMode: z.string().max(longestText),
});

const sshKeySchema = z.object({ sshKeyId: dokployId, name: shownText, publicKey: z.string().trim().min(1).max(2000) });
export type DokploySshKey = z.infer<typeof sshKeySchema>;
const privilegesForSetup: readonly string[] = ['sudo', 'root'];

interface Request {
  path: string;
  signal: AbortSignal;
  body?: object;
  limitMilliseconds?: number;
}

/** Asks once. Throws a `DokployError` when that fails. */
async function ask(
  { address, key }: DokployAccess,
  { path, signal, body, limitMilliseconds = answerMilliseconds }: Request,
): Promise<unknown> {
  let status: number;
  let text: string | null = null;
  try {
    const response = await fetch(`${address}/api/${path}`, {
      headers: { 'x-api-key': key, 'Content-Type': 'application/json' },
      ...(body && { method: 'POST', body: JSON.stringify(body) }),
      // The key must not follow to another address.
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(limitMilliseconds)]),
    });
    ({ status } = response);
    if (response.ok) text = await readLimitedText(response, mostBytes);
    else await response.body?.cancel();
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof TooLongError) throw tooLong();
    if (error instanceof Error && error.name === 'TimeoutError') {
      throw new NoAnswerInTimeError('Dokploy did not answer in time');
    }
    throw new DokployError('Dokploy cannot be reached');
  }
  if (text !== null) return parseJson(text);
  if (status === unauthorizedStatus || status === forbiddenStatus) {
    throw new DokployError('Dokploy does not accept the key of Fleet for this', status);
  }
  throw new DokployError(`Dokploy answered with HTTP ${status}`, status);
}

/** Null for anything else. The error of `JSON.parse` has a part of the text in it, so it ends here. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Names the field at most, and never what was in it. */
function read<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.infer<Schema> {
  const { success, data, error } = schema.safeParse(answer);
  if (success) return data;
  const field = error.issues[0]?.path.filter((part) => typeof part === 'string').join('.');
  throw new DokployError(`Dokploy gave an answer that Fleet does not know${field ? `, at ${field}` : ''}`);
}

/** All items, or an error when Fleet cannot read one. */
function readList<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.infer<Schema>[] {
  const items = read(z.array(z.unknown()), answer);
  if (items.length > mostRows) throw tooLong();
  return read(z.array(schema), items);
}

/** The items that Fleet can read, and how many it cannot. One strange item must not hide all others. */
function readEach<Schema extends z.ZodType>(schema: Schema, items: unknown[]) {
  if (items.length > mostRows) throw tooLong();
  const found: z.infer<Schema>[] = [];
  for (const item of items) {
    const { success, data } = schema.safeParse(item);
    if (success) found.push(data);
  }
  return { found, unreadable: items.length - found.length };
}

function readServices(answer: unknown): { services: DokployService[]; unreadable: number } {
  const services: DokployService[] = [];
  let rows = 0;
  const projects = readEach(projectSchema, read(z.array(z.unknown()), answer));
  let { unreadable } = projects;
  for (const project of projects.found) {
    rows += project.environments.length;
    if (rows > mostRows) throw tooLong();
    const environments = readEach(environmentSchema, project.environments);
    unreadable += environments.unreadable;
    for (const environment of environments.found) {
      for (const kind of serviceKinds) {
        const { list, idField, statusField } = serviceLists[kind];
        const items = z.array(z.unknown()).safeParse(environment[list]);
        if (!items.success) {
          // An older Dokploy does not know this kind. Without any other list nobody knows what is missing.
          if (kind !== 'libsql' || environment[list] !== undefined) unreadable += 1;
          continue;
        }
        rows += items.data.length;
        if (rows > mostRows) throw tooLong();
        const schema = z.object({ [idField]: dokployId, name: shownText, [statusField]: shownText });
        const readable = readEach(schema, items.data);
        unreadable += readable.unreadable;
        for (const item of readable.found) {
          services.push({
            kind,
            id: String(item[idField]),
            name: String(item.name),
            deployStatus: String(item[statusField]),
            project: { id: project.projectId, name: project.name },
            environment: { id: environment.environmentId, name: environment.name },
          });
        }
      }
    }
  }
  return { services, unreadable };
}

const withQuestion = (path: string, field: string, id: string) => `${path}?${new URLSearchParams({ [field]: id })}`;

/** What Fleet asks with the key that may only look. A question is repeated while Dokploy is away or busy. */
export function connectToDokploy(access: DokployAccess, signal: AbortSignal, pauses = retryPausesMilliseconds) {
  const get = async (path: string) => {
    for (const pause of pauses) {
      try {
        return await ask(access, { path, signal });
      } catch (error) {
        if (!(error instanceof DokployError) || error.wasRefused) throw error;
      }
      await wait(pause, undefined, { signal });
    }
    return ask(access, { path, signal });
  };
  return {
    /** The other servers that have an SSH key. Dokploy's own, on the central machine, is not among them. */
    listServers: async () => {
      const { found, unreadable } = readEach(serverSchema, read(z.array(z.unknown()), await get('server.withSSHKey')));
      return { servers: found, unreadable };
    },
    /** Every service, without the server it is on. With `unreadable` above 0, one that is not listed can still exist. */
    listServices: async () => readServices(await get('project.all')),
    /** Throws a `DokployError` with `isGone` when there is no such service any more. */
    readPlace: async ({ kind, id }: Pick<DokployService, 'kind' | 'id'>): Promise<DokployServicePlace> => {
      const answer = await get(withQuestion(`${kind}.one`, serviceLists[kind].idField, id));
      if (kind !== 'application' && kind !== 'compose') {
        return { ...read(databaseSchema, answer), domains: [], unreadable: 0, lastDeployedAt: null };
      }
      const { domains, deployments, ...place } = read(placeSchema, answer);
      const { found, unreadable } = readEach(domainSchema, domains);
      const ends = readEach(deploymentSchema, deployments)
        .found.filter(({ status }) => status === 'done')
        .map(({ finishedAt }) => finishedAt ?? '');
      return { ...place, domains: found, unreadable, lastDeployedAt: ends.sort().at(-1) || null };
    },
    /**
     * Whether the key can change something. Asks for a project without a name: Dokploy refuses a key that may only look before it
     * reads the request, and any other key because the name is missing. So nothing is made in either case.
     */
    canChange: async () => {
      await get('project.all');
      try {
        await ask(access, { path: 'project.create', signal, body: {} });
      } catch (error) {
        if (!(error instanceof DokployError)) throw error;
        if (error.status === badRequestStatus) return true;
        if (error.status === forbiddenStatus) return false;
        throw error;
      }
      throw new DokployError('Dokploy gave an answer that Fleet does not know');
    },
  };
}

/** What a job does with the key for setups. Nothing is repeated, because a request can have worked although its answer was lost. */
export function changeDokploy(access: DokployAccess, signal: AbortSignal) {
  const post = (path: string, body: object, limitMilliseconds?: number) =>
    ask(access, { path, signal, body, ...(limitMilliseconds && { limitMilliseconds }) });
  const readOrganization = async () =>
    read(z.object({ organizationId: dokployId }), await ask(access, { path: 'user.get', signal })).organizationId;
  const composeSchema = z.object({ composeId: dokployId, appName });
  /** For changes of which only the success matters. What is no JSON comes from something else than Dokploy. */
  const change = async (path: string, body: object, limitMilliseconds?: number) => {
    if ((await post(path, body, limitMilliseconds)) === null) {
      throw new DokployError('Dokploy gave an answer that Fleet does not know');
    }
  };
  return {
    /** Every other server, also one without an SSH key, which only this key can see. */
    listServers: async (): Promise<DokployServer[]> =>
      readList(wholeServerSchema, await ask(access, { path: 'server.all', signal })),
    /** Also those without a service, so that a job that was cut off finds its own again. */
    listProjects: async () =>
      readList(
        z.object({ ...projectSchema.shape, environments: z.array(projectEnvironmentSchema) }),
        await ask(access, { path: 'project.all', signal }),
      ),
    listSshKeys: async (): Promise<DokploySshKey[]> =>
      readList(sshKeySchema, await ask(access, { path: 'sshKey.all', signal })),
    /** Dokploy makes the pair, and wants it back to save it. The private key is nowhere else. */
    createSshKey: async (name: string): Promise<DokploySshKey> => {
      const organizationId = await readOrganization();
      const pair = read(
        z.object({ privateKey: z.string().min(1), publicKey: z.string().min(1) }),
        await post('sshKey.generate', { type: 'ed25519' }),
      );
      return read(sshKeySchema, await post('sshKey.create', { name, description: '', ...pair, organizationId }));
    },
    createServer: async (server: {
      name: string;
      address: string;
      port: number;
      username: string;
      sshKeyId: string;
    }) => {
      const { address: ipAddress, ...rest } = server;
      const answer = await post('server.create', {
        ...rest,
        ipAddress,
        description: '',
        serverType: 'deploy',
        enableDockerCleanup: false,
      });
      return read(wholeServerSchema, answer);
    },
    /**
     * Sends everything back that `server.update` asks for. Without `enableDockerCleanup` Dokploy would turn that on, and from then on
     * delete images on the machine by itself.
     */
    changeServer: async ({ ipAddress, ...server }: DokployServer, changed: { address?: string; sshKeyId?: string }) => {
      const { address = ipAddress, sshKeyId = server.sshKeyId } = changed;
      return read(wholeServerSchema, await post('server.update', { ...server, ipAddress: address, sshKeyId }));
    },
    /**
     * `ended` says nothing about success, because Dokploy answers the same when the setup failed. After `still running` Dokploy goes
     * on. Ask `findServerProblems` in both cases.
     */
    setUpServer: async (serverId: string): Promise<'ended' | 'still running'> => {
      try {
        await change('server.setup', { serverId }, setupMilliseconds);
        return 'ended';
      } catch (error) {
        if (error instanceof NoAnswerInTimeError) return 'still running';
        throw error;
      }
    },
    /** What is missing on a server, as the names of the parts. Empty when it is ready. */
    findServerProblems: async (serverId: string): Promise<string[]> => {
      const path = withQuestion('server.validate', 'serverId', serverId);
      const found = read(validationSchema, await ask(access, { path, signal, limitMilliseconds: 60_000 }));
      const parts: [string, boolean][] = [
        ['Docker', found.docker.enabled],
        ['Docker Swarm', found.isSwarmInstalled],
        ['the network of Dokploy', found.isDokployNetworkInstalled],
        ['Traefik', found.traefik.enabled],
        ['the folder of Dokploy', found.isMainDirectoryInstalled],
        ['sudo without a password', privilegesForSetup.includes(found.privilegeMode)],
      ];
      return parts.filter(([, isThere]) => !isThere).map(([name]) => name);
    },
    createProject: async (name: string) => {
      const answer = read(
        z.object({
          project: z.object({ projectId: dokployId }),
          environment: z.object({ environmentId: dokployId }),
        }),
        await post('project.create', { name, description: '' }),
      );
      return { projectId: answer.project.projectId, environmentId: answer.environment.environmentId };
    },
    /** Dokploy adds letters of its own to `appName`, so use the one in the answer. */
    createCompose: async (compose: { name: string; appName: string; environmentId: string; serverId: string | null }) =>
      read(composeSchema, await post('compose.create', { ...compose, composeType: 'docker-compose' })),
    saveComposeFile: async (composeId: string, composeFile: string) => {
      const source = { sourceType: 'raw', composePath: 'docker-compose.yml' };
      await change('compose.update', { composeId, composeFile, ...source });
    },
    /** The newest is not always the first. */
    listDeployments: async (composeId: string): Promise<DokployDeployment[]> => {
      const answer = await ask(access, { path: withQuestion('compose.one', 'composeId', composeId), signal });
      return readList(deploymentSchema, read(z.object({ deployments: z.unknown() }), answer).deployments);
    },
    /** Only starts it. Read `listDeployments` before: the one that is new afterwards says how it ended. */
    deployCompose: async (composeId: string) => {
      await change('compose.deploy', { composeId });
    },
    stopCompose: async (composeId: string) => {
      await change('compose.stop', { composeId }, 120_000);
    },
    startCompose: async (composeId: string) => {
      await change('compose.start', { composeId }, 120_000);
    },
  };
}
