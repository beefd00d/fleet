import { z } from 'zod';

/** Where Fleet can send messages. At most one address of each. */
export const notificationFormats = ['webhook', 'ntfy', 'discord'] as const;
export const notificationFormatSchema = z.enum(notificationFormats);
export type NotificationFormat = z.infer<typeof notificationFormatSchema>;

/** The target failed on the message this often, and nobody knows yet which of the two is at fault. */
interface FailedDelivery {
  failures: number;
}
/**
 * `unknown` is for a message that may have arrived. `refused` is sent again like one that has no entry yet, but after all
 * others: the target takes messages, only not this one.
 */
export type Delivery = 'sending' | 'sent' | 'unknown' | 'refused' | FailedDelivery;
export type Deliveries = Partial<Record<NotificationFormat, Delivery>>;

export const notificationFormatLabels: Readonly<Record<NotificationFormat, string>> = {
  webhook: 'Webhook',
  ntfy: 'ntfy',
  discord: 'Discord',
};

const longestAddress = 2000;
const discordWebhook =
  /^https:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/api\/(?:v\d{1,3}\/)?(webhooks\/\d{1,30}\/[\w-]{1,200})\/?$/;
const ntfyTopic = /^\/(?:.*\/)?([\w-]{1,64})$/;

const parseWebAddress = (text: string): URL | null => {
  const url = URL.canParse(text) ? new URL(text) : null;
  return url && ['http:', 'https:'].includes(url.protocol) ? url : null;
};

/** The path below `/api/`, with the token of the webhook in it. Null for any other address. */
export const readDiscordPath = (address: string): string | null => discordWebhook.exec(address)?.[1] ?? null;

/** Messages go to the address of the server, with the topic beside the text. */
export function readNtfyTopic(address: string): { server: string; topic: string } | null {
  const url = parseWebAddress(address);
  const topic = url && ntfyTopic.exec(url.pathname)?.[1];
  if (!url || !topic || url.search || url.hash) return null;
  return { server: `${url.origin}${url.pathname.slice(0, -topic.length)}`, topic };
}

const addressText = z.string().trim().max(longestAddress, 'This is too long for an address');
const hasNoLogin = (address: string) => {
  const url = parseWebAddress(address);
  return !url || (url.username === '' && url.password === '');
};
const loginProblem = 'Fleet cannot use an address with a user name or password in it';

/** The messages never repeat what was entered, because they can end up in the log, and whoever has one of these addresses can post to it. */
export const notificationAddressSchemas: Readonly<Record<NotificationFormat, z.ZodType<string, string>>> = {
  webhook: addressText
    .refine((address) => parseWebAddress(address) !== null, 'Enter an address that starts with https:// or http://')
    .refine(hasNoLogin, loginProblem),
  ntfy: addressText
    .refine((address) => readNtfyTopic(address) !== null, 'Enter an address like https://ntfy.sh/your-topic')
    .refine(hasNoLogin, loginProblem),
  discord: addressText.refine(
    (address) => readDiscordPath(address) !== null,
    'Enter an address like https://discord.com/api/webhooks/number/token',
  ),
};

export const notificationTargetSchema = z.discriminatedUnion('format', [
  z.strictObject({ format: z.literal('webhook'), address: notificationAddressSchemas.webhook }),
  z.strictObject({ format: z.literal('ntfy'), address: notificationAddressSchemas.ntfy }),
  z.strictObject({ format: z.literal('discord'), address: notificationAddressSchemas.discord }),
]);
export type NotificationTarget = z.infer<typeof notificationTargetSchema>;

/** What the form of one address saves. */
export const notificationTargetChangeSchema = z.strictObject({
  /** The address that the form was filled from. Empty when there was none. */
  seen: z.string().max(longestAddress),
  target: notificationTargetSchema,
});
export type NotificationTargetChange = z.infer<typeof notificationTargetChangeSchema>;

export const notificationFormatInputSchema = z.strictObject({ format: notificationFormatSchema });

/** How the last message to a target went. */
export const targetStateSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** Null when it worked. */
  problem: z.string().nullable(),
  /** In a row. */
  failures: z.int().min(0),
  /** Not before this moment. Null when it worked. */
  retryAt: z.iso.datetime().nullable(),
});
export type TargetState = z.infer<typeof targetStateSchema>;

/** `unknown` when it was sent and no answer came. */
export type MessageState = 'waiting' | 'for_summary' | 'in_summary' | 'sent' | 'unknown' | 'given_up';
