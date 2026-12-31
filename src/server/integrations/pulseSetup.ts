import { z } from 'zod';
import type { PulseAccess } from '../../shared';
import { askPulse, notFoundStatus, PulseError, readAnswer, shownText } from './pulse';

/** All that an agent needs: to send how the machine and its containers are. It can read nothing. */
const agentScopes = ['agent:report', 'docker:report'];
const proxmoxType = 'pve';
const badRequestStatus = 400;

const idSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const createdTokenSchema = z.object({
  // Goes into a file on the machine, so nothing else may be in it.
  token: z.string().regex(/^[A-Za-z0-9_-]{32,}$/),
  record: z.object({ id: idSchema }),
});
const tokensSchema = z.array(z.object({ id: idSchema, name: z.string() }));
const reportersSchema = z.object({
  data: z.array(z.object({ agent: z.object({ tokenId: z.string().nullish() }).nullish() })),
});
const nodesSchema = z.array(
  z.object({ id: z.string(), type: z.string(), host: z.string(), tokenName: z.string().nullish() }),
);

interface Asking {
  access: PulseAccess;
  signal: AbortSignal;
}
type Request = Parameters<typeof askPulse>[0]['request'];

const askWithSetupToken = ({ access, signal }: Asking, path: string, request?: Request) =>
  askPulse({ address: access.address, token: access.setupToken, path, signal, ...(request && { request }) });

const agentTokenName = (machineId: string) => `fleet-agent-${machineId}`;

/** Makes the token of the agent on one machine. Pulse binds a token to the first agent that uses it, so each needs its own. */
export async function createAgentToken(asking: Asking, machineId: string) {
  const body = { name: agentTokenName(machineId), scopes: agentScopes };
  const answer = await askWithSetupToken(asking, '/api/security/tokens', { method: 'POST', body });
  const { token, record } = readAnswer(createdTokenSchema, answer);
  return { token, id: record.id };
}

export async function removeAgentToken(asking: Asking, id: string) {
  try {
    await askWithSetupToken(asking, `/api/security/tokens/${id}`, { method: 'DELETE' });
  } catch (error) {
    if (!(error instanceof PulseError) || error.status !== notFoundStatus) throw error;
  }
}

/** Removes the tokens that the machine had before this one. */
export async function removeOldAgentTokens(asking: Asking, machineId: string, currentId: string) {
  const answer = await askWithSetupToken(asking, '/api/security/tokens');
  // Pulse gives the list alone, or inside an object.
  const wrapped = z.object({ tokens: tokensSchema }).safeParse(answer).data;
  const tokens = wrapped?.tokens ?? readAnswer(tokensSchema, answer);
  const old = tokens.filter(({ id, name }) => name === agentTokenName(machineId) && id !== currentId);
  for (const { id } of old) await removeAgentToken(asking, id);
  return old.length;
}

/** Whether the agent with this token has sent something. */
export async function hasAgentReported({ access, signal }: Asking, tokenId: string): Promise<boolean> {
  const answer = await askPulse({
    address: access.address,
    token: access.readToken,
    // The newest are not always first, but no owner has more than this many.
    path: '/api/resources?type=agent&limit=100',
    signal,
  });
  return readAnswer(reportersSchema, answer).data.some(({ agent }) => agent?.tokenId === tokenId);
}

export interface ProxmoxNode {
  name: string;
  /** Its address on the tailnet with the port of the panel. */
  host: string;
  /** Such as `fleet@pve!fleet-atlas`. */
  tokenId: string;
  secret: string;
  /** Of its certificate, which nobody else has signed. SHA-256 in hexadecimal digits. */
  fingerprint: string;
}

/** Lets Pulse read a node through its API, or corrects how it does. */
export async function saveProxmoxNode(asking: Asking, node: ProxmoxNode): Promise<'added' | 'updated'> {
  const nodes = readAnswer(nodesSchema, await askWithSetupToken(asking, '/api/config/nodes'));
  // The address can be a new one after the node joined the tailnet again.
  const known = nodes.find(
    ({ type, host, tokenName }) => type === proxmoxType && (host === node.host || tokenName === node.tokenId),
  );
  const body = {
    type: proxmoxType,
    name: node.name,
    host: node.host,
    tokenName: node.tokenId,
    tokenValue: node.secret,
    fingerprint: node.fingerprint,
    verifySSL: true,
  };
  if (known) {
    const path = `/api/config/nodes/${encodeURIComponent(known.id)}`;
    await askWithSetupToken(asking, path, { method: 'PUT', body });
    return 'updated';
  }
  await askWithSetupToken(asking, '/api/config/nodes', { method: 'POST', body });
  return 'added';
}

const trueNasPath = '/api/truenas/connections';
/** Longer than the 10 seconds after which Pulse itself gives up. */
const trueNasTestMilliseconds = 20_000;
const connectionsSchema = z
  .array(
    z
      .object({
        id: idSchema,
        name: shownText,
        host: shownText,
        port: z.int().nullish(),
        enabled: z.boolean().nullish(),
        username: z.string().nullish(),
        fingerprint: z.string().nullish(),
        insecureSkipVerify: z.boolean().nullish(),
      })
      .transform(({ port, enabled, username, fingerprint, insecureSkipVerify, ...one }) => ({
        ...one,
        port: port ?? null,
        isOn: enabled !== false,
        username: username || null,
        fingerprint: fingerprint || null,
        // Otherwise an authority vouches for the certificate, and the fingerprint can be an old one.
        isTiedToCertificate: Boolean(fingerprint) && insecureSkipVerify === true,
      })),
  )
  .nullable()
  .transform((connections) => connections ?? []);

export type SavedTrueNasConnection = z.infer<typeof connectionsSchema>[number];

/** Every TrueNAS system that Pulse reads or should read, without its key. */
export const listTrueNasConnections = async (asking: Asking) =>
  readAnswer(connectionsSchema, await askWithSetupToken(asking, trueNasPath));

export interface TrueNasConnection {
  name: string;
  /** An address that Pulse can reach. */
  host: string;
  port: number;
  username: string;
  apiKey: string;
  /** Of its certificate, which nobody else has signed. SHA-256 as browsers show it. */
  fingerprint: string;
}

const describeConnection = (connection: TrueNasConnection) => ({
  ...connection,
  useHttps: true,
  // Pulse compares the fingerprint only when it does not ask an authority about the certificate.
  insecureSkipVerify: true,
  enabled: true,
  monitorPools: true,
  monitorDatasets: true,
  monitorReplication: true,
});

/** False when Pulse says that it cannot log in to TrueNAS. */
async function testTrueNas(asking: Asking, path: string, body?: object): Promise<boolean> {
  try {
    await askPulse({
      address: asking.access.address,
      token: asking.access.setupToken,
      path,
      signal: asking.signal,
      request: { method: 'POST', ...(body && { body }) },
      limitMilliseconds: trueNasTestMilliseconds,
    });
    return true;
  } catch (error) {
    if (error instanceof PulseError && error.status === badRequestStatus) return false;
    throw error;
  }
}

/** Whether Pulse can log in to TrueNAS with it. Saves nothing. */
export const canPulseReadTrueNas = (asking: Asking, connection: TrueNasConnection) =>
  testTrueNas(asking, `${trueNasPath}/test`, describeConnection(connection));

/** The same for one that Pulse has saved. */
export const doesTrueNasConnectionWork = (asking: Asking, id: string) =>
  testTrueNas(asking, `${trueNasPath}/${id}/test`);

/** Adds it, or replaces what Pulse has under `id`. Gives its ID. */
export async function saveTrueNasConnection(asking: Asking, connection: TrueNasConnection, id: string | null) {
  const body = describeConnection(connection);
  const answer = await (id === null
    ? askWithSetupToken(asking, trueNasPath, { method: 'POST', body })
    : askWithSetupToken(asking, `${trueNasPath}/${id}`, { method: 'PUT', body }));
  return readAnswer(z.object({ id: idSchema }), answer).id;
}
