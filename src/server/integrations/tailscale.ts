import { z } from 'zod';
import type { WorkerSettings } from '../settings';

const apiAddress = 'https://api.tailscale.com/api/v2';
const answerMilliseconds = 30_000;
const secondsPerMinute = 60;
/** The tag of every server that Fleet sets up. The Tailscale policy decides by it who may reach the machine. */
export const serverTag = 'tag:server';

const tokenSchema = z.object({ access_token: z.string().min(1) });
const authKeySchema = z.object({ key: z.string().startsWith('tskey-') });

export interface TailscaleClient {
  clientId: string;
  clientSecret: string;
}

type ClientSettings = Pick<WorkerSettings, 'FLEET_TAILSCALE_CLIENT_ID' | 'FLEET_TAILSCALE_CLIENT_SECRET'>;

export const findTailscaleClient = ({
  FLEET_TAILSCALE_CLIENT_ID: clientId,
  FLEET_TAILSCALE_CLIENT_SECRET: clientSecret,
}: ClientSettings): TailscaleClient | null => (clientId && clientSecret ? { clientId, clientSecret } : null);

/** Makes a key with which one server can join the tailnet once. */
export async function createAuthKey(
  client: TailscaleClient,
  { validMinutes, signal }: { validMinutes: number; signal?: AbortSignal },
): Promise<string> {
  const { access_token: token } = await ask(
    '/oauth/token',
    { body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret }) },
    tokenSchema,
    signal,
  );
  const create = { reusable: false, ephemeral: false, preauthorized: true, tags: [serverTag] };
  const { key } = await ask(
    '/tailnet/-/keys',
    {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        capabilities: { devices: { create } },
        expirySeconds: validMinutes * secondsPerMinute,
        description: 'Fleet machine setup',
      }),
    },
    authKeySchema,
    signal,
  );
  return key;
}

async function ask<Schema extends z.ZodType>(
  path: string,
  request: Pick<RequestInit, 'body' | 'headers'>,
  schema: Schema,
  signal: AbortSignal | undefined,
): Promise<z.infer<Schema>> {
  const response = await fetch(apiAddress + path, {
    ...request,
    method: 'POST',
    signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(answerMilliseconds)]),
  });
  // Never the text of the answer, because it could repeat what was sent.
  if (!response.ok) throw new Error(`Tailscale answered ${response.status} to ${path}`);
  return schema.parse(await response.json());
}
