import { setTimeout as wait } from 'node:timers/promises';
import { z } from 'zod';
import type { ExternalItem, Integration, TailscaleClient } from '../../shared';
import { connectToTailscale, TailscaleError } from './tailscale';

/** Its key in `integration_state`, `integration_link`, `snapshot` and `discovered_item`. */
export const tailscaleKey = 'tailscale';

const limitMilliseconds = 10_000;
const retryPausesMilliseconds = [1000, 4000];
const longestText = 200;
/** How Tailscale writes a moment that does not exist, such as the end of a key that never expires. */
const noMomentStart = '0001-';

/** Devices choose their names themselves, so they are cut and have nothing invisible in them. */
const shownText = z.string().transform((text) => text.replace(/\p{C}/gu, '').slice(0, longestText));
const moment = z
  .union([z.iso.datetime({ offset: true }), z.literal('')])
  .transform((text) => (text === '' || text.startsWith(noMomentStart) ? null : new Date(text).toISOString()));

// The default fields of the API, of which these are the ones that Fleet uses. Those that are left out are unknown.
const deviceSchema = z.object({
  nodeId: z.string().min(1).max(longestText),
  name: shownText,
  addresses: z
    .array(z.union([z.ipv4(), z.ipv6()]))
    .nullish()
    .transform((addresses) => addresses ?? []),
  os: shownText.nullish(),
  user: shownText.nullish(),
  tags: z.array(shownText).nullish(),
  created: moment.nullish(),
  connectedToControl: z.boolean().nullish(),
  lastSeen: moment.nullish(),
  expires: moment.nullish(),
  keyExpiryDisabled: z.boolean().nullish(),
  authorized: z.boolean().nullish(),
  isExternal: z.boolean().nullish(),
});
type Device = z.infer<typeof deviceSchema>;
const answerSchema = z.object({ devices: z.array(deviceSchema) });

/** What `snapshot` keeps about a machine. */
export const tailscaleSnapshotSchema = z.object({
  /** In lower case, without the name of the tailnet. */
  name: z.string(),
  /** Null when Tailscale does not say it. */
  isOnline: z.boolean().nullable(),
  /** When it was last online. Null while it is, and when it never was. */
  lastSeenAt: z.iso.datetime().nullable(),
  /** Null when the key never expires. */
  keyExpiresAt: z.iso.datetime().nullable(),
  /** The device is no longer on the tailnet. */
  isRemoved: z.boolean(),
});
export type TailscaleSnapshot = z.infer<typeof tailscaleSnapshotSchema>;

const shortNameOf = ({ name }: Device) => (name.split('.')[0] ?? '').toLowerCase();

function describeDevice(device: Device): ExternalItem {
  const { nodeId, name, addresses, os, user, tags, created, connectedToControl, lastSeen } = device;
  const details = {
    'Full name': name,
    System: os || null,
    Tags: tags?.join(', ') || null,
    'Added by': user || null,
    'On the tailnet since': created ?? null,
    'Last seen': connectedToControl ? 'Online' : (lastSeen ?? null),
    Note: device.isExternal
      ? 'Shared with you from another tailnet'
      : device.authorized === false
        ? 'Waiting for your approval in Tailscale'
        : null,
  };
  return {
    externalId: nodeId,
    name: shortNameOf(device),
    addresses,
    hasForeignName: Boolean(device.isExternal) || device.authorized === false,
    details,
  };
}

const describeSnapshot = (device: Device): TailscaleSnapshot => ({
  name: shortNameOf(device),
  isOnline: device.connectedToControl ?? null,
  lastSeenAt: device.connectedToControl ? null : (device.lastSeen ?? null),
  keyExpiresAt: device.keyExpiryDisabled ? null : (device.expires ?? null),
  isRemoved: false,
});

interface Connection {
  address: string;
  client: TailscaleClient;
  /** Before each repetition. */
  pauses?: readonly number[];
}

/** The devices of the tailnet for one poll: Tailscale is asked once, whatever is read from the answer. */
export function createTailscaleIntegration({
  address,
  client,
  pauses = retryPausesMilliseconds,
}: Connection): Integration<TailscaleSnapshot> {
  let answer: Promise<Device[]> | undefined;

  const ask = async (signal: AbortSignal): Promise<Device[]> => {
    const tailscale = await connectToTailscale({ address, client, signal, limitMilliseconds });
    const { success, data, error } = answerSchema.safeParse(await tailscale.listDevices());
    if (!success) {
      const field = error.issues[0]?.path.join('.');
      throw new TailscaleError(
        `Tailscale sent a response that Fleet does not recognize${field ? `, at ${field}` : ''}`,
      );
    }
    // Fleet's own machine is always there. Taken as it is, an empty list would remove every device.
    if (data.devices.length === 0) throw new TailscaleError('Tailscale sent an empty device list');
    return data.devices;
  };
  const askAgain = async (signal: AbortSignal): Promise<Device[]> => {
    for (const pause of pauses) {
      try {
        return await ask(signal);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof TailscaleError) || error.wasRefused) throw error;
      }
      await wait(pause, undefined, { signal });
    }
    return ask(signal);
  };
  const read = (signal: AbortSignal) => (answer ??= askAgain(signal));

  return {
    key: tailscaleKey,
    health: async (signal) => {
      try {
        await read(signal);
        return { isWorking: true, version: null };
      } catch (error) {
        if (!(error instanceof TailscaleError)) throw error;
        return { isWorking: false, problem: error.message };
      }
    },
    listExternal: async (signal) => (await read(signal)).map(describeDevice),
    fetchSnapshot: async (externalId, signal) => {
      const device = (await read(signal)).find(({ nodeId }) => nodeId === externalId);
      return device ? describeSnapshot(device) : null;
    },
  };
}
