import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import {
  readDiscordPath,
  readNtfyTopic,
  type CheckSeverity,
  type NotificationKind,
  type NotificationTarget,
} from '../../shared';
import { cutText, cleanText, escapeDiscord } from './messageText';

export interface Message {
  /** Stays the same when it is sent again, so that a receiver can recognize it. */
  id: string;
  kind: NotificationKind;
  severity: CheckSeverity | null;
  machineName: string | null;
  title: string;
  body: string;
  createdAt: Date;
}

/**
 * What is at fault when a message does not arrive. `message`: the target works and does not take this one. `unclear`: the target answered with an
 * error, which one bad message can cause as well as a target that is broken.
 */
type Blame = 'target' | 'message' | 'unclear';

/**
 * `failed` when it surely did not arrive, so that it can be sent again. `unknown` when the connection was open and no answer came: it can
 * have arrived. The problem never has the address in it.
 */
export type SendOutcome =
  | { status: 'delivered' }
  | { status: 'failed'; problem: string; pauseMilliseconds: number | null; blame: Blame }
  | { status: 'unknown'; problem: string };

interface SendOptions {
  discordAddress: string;
  /** Aborted when the worker stops. What is on its way then still gets a moment for its answer. */
  signal?: AbortSignal | undefined;
}

const answerLimitMilliseconds = 10_000;
/** Docker ends the worker 1 minute after it asked it to stop, and other work needs most of that. */
const lastMomentMilliseconds = 5000;

const longestTitleBytes = 200;
/** ntfy makes a file of a message above 4096 bytes. */
const longestBodyBytes = 3500;
/** Discord allows 4096 characters, and escaping can double them. */
const longestDiscordBodyBytes = 2000;
/** Of 256 characters. */
const longestDiscordTitleBytes = 120;

const ntfyPriorities: Readonly<Record<CheckSeverity, number>> = { critical: 5, warning: 4, notice: 3 };
const usualNtfyPriority = 3;
const discordColors: Readonly<Record<CheckSeverity, number>> = {
  critical: 0xcf1322,
  warning: 0xd48806,
  notice: 0x0958d9,
};

const tooManyRequests = 429;
const firstSuccess = 200;
const firstRedirect = 300;
const firstRefusal = 400;
const longestPauseMilliseconds = 3_600_000;
const millisecondsPerSecond = 1000;

/** Writes the message in the format of the target, and sends it once. Never throws. */
export async function sendMessage(
  target: NotificationTarget,
  message: Message,
  { discordAddress, signal }: SendOptions,
): Promise<SendOutcome> {
  const request = writeRequest(target, message, discordAddress);
  return request
    ? post(request, signal)
    : {
        status: 'failed',
        problem: 'Fleet does not recognize the format of the address',
        pauseMilliseconds: null,
        blame: 'target',
      };
}

interface PostRequest {
  address: string;
  content: unknown;
}

function writeRequest(target: NotificationTarget, message: Message, discordAddress: string): PostRequest | null {
  const { id, kind, severity, machineName, createdAt } = message;
  const title = cutText(cleanText(message.title).replaceAll('\n', ' '), longestTitleBytes);
  const body = cleanText(message.body);
  if (target.format === 'webhook') {
    return {
      address: target.address,
      content: {
        id,
        kind,
        severity,
        machine: machineName,
        title,
        body: cutText(body, longestBodyBytes),
        createdAt: createdAt.toISOString(),
      },
    };
  }
  if (target.format === 'ntfy') {
    const place = readNtfyTopic(target.address);
    return (
      place && {
        address: place.server,
        content: {
          topic: place.topic,
          title,
          message: cutText(body, longestBodyBytes),
          priority: severity ? ntfyPriorities[severity] : usualNtfyPriority,
        },
      }
    );
  }
  const path = readDiscordPath(target.address);
  return path === null
    ? null
    : {
        // With `wait`, Discord answers only once the message is saved.
        address: `${discordAddress}/api/${path}?wait=true`,
        content: {
          embeds: [
            {
              title: escapeDiscord(cutText(title, longestDiscordTitleBytes)),
              description: escapeDiscord(cutText(body, longestDiscordBodyBytes)),
              ...(severity && { color: discordColors[severity] }),
            },
          ],
          allowed_mentions: { parse: [] },
        },
      };
}

/** Not `fetch`: that does not say whether anything was sent when it fails, and it repeats the address in some of its errors. */
function post({ address, content }: PostRequest, signal: AbortSignal | undefined): Promise<SendOutcome> {
  return new Promise((resolve) => {
    const url = new URL(address);
    const isEncrypted = url.protocol === 'https:';
    const body = Buffer.from(JSON.stringify(content));
    let wasConnected = false;
    let lastMoment: NodeJS.Timeout | undefined;
    const fail = (
      problem: string,
      { pauseMilliseconds = null, blame = 'target' }: { pauseMilliseconds?: number | null; blame?: Blame } = {},
    ): SendOutcome => ({ status: 'failed', problem, pauseMilliseconds, blame });
    const request = (isEncrypted ? requestHttps : requestHttp)(url, {
      method: 'POST',
      // A connection of its own, because one that is kept can end just when it is used again.
      agent: false,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, 'User-Agent': 'Fleet' },
    });
    const end = (outcome: SendOutcome) => {
      clearTimeout(limit);
      clearTimeout(lastMoment);
      signal?.removeEventListener('abort', hurry);
      request.destroy();
      resolve(outcome);
    };
    const giveUp = () =>
      end(
        wasConnected
          ? {
              status: 'unknown',
              problem: 'There was no response in time, so Fleet does not know whether the message arrived',
            }
          : fail('The server cannot be reached'),
      );
    const hurry = () => {
      lastMoment = setTimeout(giveUp, lastMomentMilliseconds);
    };
    const limit = setTimeout(giveUp, answerLimitMilliseconds);
    if (signal?.aborted) hurry();
    else signal?.addEventListener('abort', hurry, { once: true });
    request.once('socket', (socket) =>
      socket.once(isEncrypted ? 'secureConnect' : 'connect', () => {
        wasConnected = true;
      }),
    );
    request.once('response', ({ statusCode = 0, headers }) => end(readAnswer(statusCode, headers['retry-after'])));
    // It is also called when the request is ended after an outcome, which then stays.
    request.on('error', (error: NodeJS.ErrnoException) =>
      end(
        wasConnected
          ? {
              status: 'unknown',
              problem: 'The connection ended without a response, so Fleet does not know whether the message arrived',
            }
          : fail(describeConnectionProblem(error)),
      ),
    );
    request.end(body);

    function readAnswer(status: number, retryAfter: string | undefined): SendOutcome {
      if (status >= firstSuccess && status < firstRedirect) return { status: 'delivered' };
      if (status >= firstRedirect && status < firstRefusal) {
        return fail(
          `The server responded with a redirect (HTTP ${status}), which Fleet does not follow. Enter the address that it points to`,
        );
      }
      if (answersOfProxies.includes(status)) {
        return {
          status: 'unknown',
          problem: `A server in between got no response in time (HTTP ${status}), so Fleet does not know whether the message arrived`,
        };
      }
      if (status !== tooManyRequests) {
        return fail(`The server responded with HTTP ${status}`, {
          blame: refusalsOfMessage.includes(status) ? 'message' : 'unclear',
        });
      }
      const pause = Number(retryAfter ?? Number.NaN) * millisecondsPerSecond;
      return fail('The server asks Fleet to send less often (HTTP 429)', {
        pauseMilliseconds: Number.isFinite(pause) && pause >= 0 ? Math.min(pause, longestPauseMilliseconds) : null,
      });
    }
  });
}

/** The form of the message is wrong, it is too large, or what is in it is not accepted. Others can also be about the address or the server. */
const refusalsOfMessage: readonly number[] = [400, 413, 422];

/** A proxy passed the message on and then waited too long: the standard one, and that of Cloudflare. */
const answersOfProxies: readonly number[] = [504, 524];

const unknownNames: readonly (string | undefined)[] = ['ENOTFOUND', 'EAI_AGAIN'];

/** The message of the error has the name of the server in it, so only its code is used. */
export function describeConnectionProblem({ code }: NodeJS.ErrnoException): string {
  if (unknownNames.includes(code)) return 'The server name was not found in DNS';
  if (code === 'ECONNREFUSED') return 'The server refused the connection';
  if (code?.startsWith('ERR_TLS') || code?.includes('CERT') || code?.includes('SSL')) {
    return `The server has no valid certificate (${code})`;
  }
  return `The server cannot be reached${code ? ` (${code})` : ''}`;
}
