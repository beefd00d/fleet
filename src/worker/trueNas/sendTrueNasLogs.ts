import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Reader } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { queryLogs, quoteForLogsQl, VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { findLogsSkip } from '../../server/logServers/findLogsSkip';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { cleanText } from '../../server/trueNas/plainText';
import { logSyslogPort, noTrueNasLogs, type TrueNasLogs } from '../../shared';
import { askFor } from './planSetup';
import { withTemporaryKey, type SetupContext } from './temporaryAccess';
import { TrueNasError, type TrueNasClient } from './trueNasClient';

/** TrueNAS takes no more. */
const mostPlaces = 2;
const transport = 'TCP';
const longestHost = 200;

/** Kept as it is, because TrueNAS replaces its whole list with what it is sent. */
const placeSchema = z.looseObject({ host: z.string(), transport: z.string() });
/** Before 25.10 there was one place, with another name. */
const syslogSchema = z.object({ syslogservers: z.array(placeSchema).optional(), syslog_audit: z.boolean().optional() });

const readSyslog = (client: TrueNasClient) => askFor(client, 'system.advanced.config', syslogSchema);

const isSameHost = (first: string, second: string) => first.trim().toLowerCase() === second.toLowerCase();

const withProblem = (problem: string): TrueNasLogs => ({ ...noTrueNasLogs, problem });

/** What is missing until TrueNAS sends its logs and audit logs to each log server. */
export async function planLogs(client: TrueNasClient, database: Reader): Promise<TrueNasLogs> {
  const skip = findLogsSkip(database);
  if (skip) return withProblem(skip);
  const { syslogservers: places, syslog_audit: isAuditSent } = await readSyslog(client);
  if (!places) return withProblem('This TrueNAS is older than 25.10, and can send its logs to one server at most');
  const wanted = (readLogServers(database) ?? []).map(({ machineId, address }) => ({
    name: database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name ?? address,
    host: `${address}:${logSyslogPort}`,
  }));
  const servers: TrueNasLogs['servers'] = [];
  const problems: string[] = [];
  let freePlaces = mostPlaces - places.length;
  for (const { name, host } of wanted) {
    const place = places.find((one) => isSameHost(one.host, host));
    if (place && place.transport !== transport) {
      problems.push(
        `TrueNAS sends to ${name} over ${cleanText(place.transport, longestHost)}, and the log server takes only ${transport}. Fleet changes no server that is there already`,
      );
    } else if (place) servers.push({ name, host, isThere: true });
    else if (freePlaces > 0) {
      servers.push({ name, host, isThere: false });
      freePlaces -= 1;
    } else {
      problems.push(
        `TrueNAS has no free place for ${name}. It takes ${mostPlaces} servers, and Fleet replaces none that is there already`,
      );
    }
  }
  return {
    servers,
    others: places
      .filter(({ host }) => !wanted.some((one) => isSameHost(host, one.host)))
      .map(({ host }) => cleanText(host, longestHost)),
    turnsOnAudit: servers.length > 0 && !isAuditSent,
    problem: problems.join('. ') || null,
  };
}

/** Makes what `planLogs` found in one change, so that no part of it can be left out. */
export async function addLogServers(client: TrueNasClient, { servers, turnsOnAudit }: TrueNasLogs) {
  const added = servers.filter(({ isThere }) => !isThere).map(({ host }) => ({ host, transport }));
  if (added.length === 0 && !turnsOnAudit) return;
  const { syslogservers: places = [] } = await readSyslog(client);
  await client.call('system.advanced.update', [
    { ...(added.length > 0 && { syslogservers: [...places, ...added] }), syslog_audit: true },
  ]);
}

const sessionsSchema = z.array(z.object({ id: z.uuid() })).length(1);
/** Few, because TrueNAS counts logins. The connection to a log server can need a minute. */
const proofPauses = [2000, 10_000, 30_000, 60_000];
const arrivalMilliseconds = 5000;
const searchedMilliseconds = 10 * 60_000;
const mostAnswerBytes = 1024 * 1024;

/**
 * The names of those on which no line of this TrueNAS arrived. Each login of Fleet is a line of the audit log with the
 * ID of its session, which no other system can have.
 */
export async function findServersWithoutLine(
  context: SetupContext,
  servers: TrueNasLogs['servers'],
): Promise<{ names: string[] } | { problem: string }> {
  const { database, settings, signal, protectSecret } = context;
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') {
    return {
      problem: 'Fleet did not look whether a line arrived, because it cannot open the tokens of the log servers',
    };
  }
  const { readToken } = saved.access;
  protectSecret(readToken);
  const sessions: string[] = [];
  let waiting = (readLogServers(database) ?? []).flatMap((server) => {
    const found = servers.find(({ host }) => host === `${server.address}:${logSyslogPort}`);
    return found ? [{ server, name: found.name }] : [];
  });
  for (const pause of proofPauses) {
    await wait(pause, undefined, { signal });
    sessions.push(await readSession(context));
    await wait(arrivalMilliseconds, undefined, { signal });
    const now = Date.now();
    const question = {
      query: `TNAUDIT.sess:in(${sessions.map(quoteForLogsQl).join(',')}) | fields _time`,
      from: new Date(now - searchedMilliseconds),
      until: new Date(now + searchedMilliseconds),
      mostRows: 1,
      mostBytes: mostAnswerBytes,
      signal,
    };
    const answers = await Promise.all(
      waiting.map(async (one) => ({ one, hasLine: await hasRow(() => queryLogs(one.server, readToken, question)) })),
    );
    waiting = answers.filter(({ hasLine }) => !hasLine).map(({ one }) => one);
    if (waiting.length === 0) break;
  }
  return { names: waiting.map(({ name }) => name) };
}

/** A log server that does not answer has no line for all that Fleet knows. */
async function hasRow(ask: () => ReturnType<typeof queryLogs>): Promise<boolean> {
  try {
    return (await ask()).rows.length > 0;
  } catch (error) {
    if (error instanceof VictoriaLogsError) return false;
    throw error;
  }
}

/** Logs in once more, and gives the ID of that session. */
const readSession = (context: SetupContext) =>
  withTemporaryKey(context, async (client) => {
    const [session] = await askFor(client, 'auth.sessions', sessionsSchema, [[['current', '=', true]]]);
    if (!session) throw new TrueNasError('answer', 'TrueNAS does not say which session is that of Fleet');
    return session.id;
  });
