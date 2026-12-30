import { z } from 'zod';

const apiAddress = 'https://api.tailscale.com/api/v2';
const answerMilliseconds = 30_000;
/** Long enough for the installation of Tailscale on a slow machine. */
const authKeySeconds = 15 * 60;

const tokenSchema = z.object({ access_token: z.string().min(1) });
const authKeySchema = z.object({ key: z.string().startsWith('tskey-') });

export interface TailscaleClient {
  clientId: string;
  clientSecret: string;
}

/** Makes a key with which one machine can join the tailnet once, with this tag. */
export async function createAuthKey(client: TailscaleClient, tag: string, signal: AbortSignal): Promise<string> {
  const { access_token: token } = await ask(
    '/oauth/token',
    { body: new URLSearchParams({ client_id: client.clientId, client_secret: client.clientSecret }) },
    tokenSchema,
    signal,
  );
  const create = { reusable: false, ephemeral: false, preauthorized: true, tags: [tag] };
  const { key } = await ask(
    '/tailnet/-/keys',
    {
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        capabilities: { devices: { create } },
        expirySeconds: authKeySeconds,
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
  signal: AbortSignal,
): Promise<z.infer<Schema>> {
  const response = await fetch(apiAddress + path, {
    ...request,
    method: 'POST',
    signal: AbortSignal.any([signal, AbortSignal.timeout(answerMilliseconds)]),
  });
  // Never the text of the answer, because it could repeat what was sent.
  if (!response.ok) throw new Error(`Tailscale answered ${response.status} to ${path}`);
  return schema.parse(await response.json());
}
