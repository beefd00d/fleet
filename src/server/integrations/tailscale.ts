import { z } from 'zod';
import { serverTag, type TailscaleClient } from '../../shared';

const answerMilliseconds = 30_000;
const secondsPerMinute = 60;
/** How the admin console calls what Fleet needs. In the API they are `auth_keys` and `devices:core:read`. */
const keysScope = '"Auth Keys: Write"';
const missingDevicesScope =
  'The client has no permission to read devices, so Fleet cannot see which machines are online. Give it the scope "Devices, Core: Read"';

const badRequestStatus = 400;
/** For a scope that the client does not have. Tested on 2026-12-30: it answers 404, and the documentation says 403. */
const missingScopeStatuses: readonly number[] = [403, 404];
const temporaryStatuses: readonly number[] = [408, 429];
const firstServerErrorStatus = 500;

const tokenSchema = z.object({ access_token: z.string().min(1) });
const authKeySchema = z.object({ id: z.string().regex(/^[A-Za-z0-9]+$/), key: z.string().startsWith('tskey-') });

/** The message is a sentence for the owner, without secrets. */
export class TailscaleError extends Error {
  constructor(
    message: string,
    /** Null when there was no answer that Fleet can use. */
    readonly status: number | null = null,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }

  /** False when Tailscale is away or busy, which says nothing about the client. */
  get wasRefused() {
    return this.status !== null && this.status < firstServerErrorStatus && !temporaryStatuses.includes(this.status);
  }
}

interface Connection {
  address: string;
  client: TailscaleClient;
  signal?: AbortSignal | undefined;
  /** For each question. */
  limitMilliseconds?: number;
}

/** Asks for the rights of the client. Every function throws a `TailscaleError` when it fails. */
export async function connectToTailscale({
  address,
  client,
  signal,
  limitMilliseconds = answerMilliseconds,
}: Connection) {
  const ask = async (path: string, request: RequestInit = {}): Promise<unknown> => {
    let response: Response;
    try {
      response = await fetch(address + path, {
        ...request,
        // The secret must not follow to another address.
        redirect: 'error',
        signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(limitMilliseconds)]),
      });
      // Never the text of a refusal, because it could repeat what was sent.
      if (response.ok) return parseJson(await response.text());
    } catch (error) {
      signal?.throwIfAborted();
      throw new TailscaleError('Tailscale cannot be reached', null, { cause: error });
    }
    throw new TailscaleError(`Tailscale responded with HTTP ${response.status}`, response.status);
  };

  const { clientId, clientSecret } = client;
  const token = await ask('/oauth/token', {
    method: 'POST',
    body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret }),
  }).catch(explain(() => 'Tailscale does not accept this client ID and secret'));
  const headers = {
    Authorization: `Bearer ${read(tokenSchema, token).access_token}`,
    'Content-Type': 'application/json',
  };

  const createKey = async (isEphemeral: boolean, expirySeconds: number, description: string) => {
    const create = { reusable: false, ephemeral: isEphemeral, preauthorized: true, tags: [serverTag] };
    const answer = await ask('/tailnet/-/keys', {
      method: 'POST',
      headers,
      body: JSON.stringify({ capabilities: { devices: { create } }, expirySeconds, description }),
    }).catch(
      explain((status) => {
        if (missingScopeStatuses.includes(status)) {
          return `The client has no permission to create keys for new machines. Give it the scope ${keysScope}`;
        }
        return status === badRequestStatus
          ? `The client may not use ${serverTag}. Add this tag to the client, and to the tag owners in the policy file`
          : undefined;
      }),
    );
    return read(authKeySchema, answer);
  };

  /** All devices of the tailnet, as Tailscale describes them. */
  const listDevices = () =>
    ask('/tailnet/-/devices', { headers }).catch(
      explain((status) => (missingScopeStatuses.includes(status) ? missingDevicesScope : undefined)),
    );

  return {
    listDevices,
    /** Makes a key with which one server can join the tailnet once. */
    createServerKey: async (validMinutes: number) =>
      (await createKey(false, validMinutes * secondsPerMinute, 'Fleet machine setup')).key,
    /** Makes a key like that for one second and deletes it. Null, or what is left to know when it could not be deleted. */
    tryServerKey: async (): Promise<string | null> => {
      const { id } = await createKey(true, 1, 'Fleet test');
      try {
        await ask(`/tailnet/-/keys/${id}`, { method: 'DELETE', headers });
        return null;
      } catch (error) {
        if (!(error instanceof TailscaleError)) throw error;
        return 'Tailscale did not delete the key that Fleet created for this test. The key was valid for only one second';
      }
    },
    /** Null when the client may read devices, else what is missing. */
    findDevicesProblem: async (): Promise<string | null> => {
      try {
        await listDevices();
        return null;
      } catch (error) {
        if (!(error instanceof TailscaleError && error.message === missingDevicesScope)) throw error;
        return error.message;
      }
    },
  };
}

/** Null for anything else, which no schema here accepts. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** Puts a sentence for the owner in the place of a refusal, when `describe` knows one. */
const explain =
  (describe: (status: number) => string | undefined) =>
  (error: unknown): never => {
    if (!(error instanceof TailscaleError) || error.status === null || !error.wasRefused) throw error;
    throw new TailscaleError(describe(error.status) ?? error.message, error.status);
  };

function read<Schema extends z.ZodType>(schema: Schema, answer: unknown): z.infer<Schema> {
  const result = schema.safeParse(answer);
  if (!result.success) throw new TailscaleError('Tailscale sent a response that Fleet does not recognize');
  return result.data;
}
