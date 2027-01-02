import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Reader } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { queryLogs, quoteForLogsQl, VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { findLogsSkip } from '../../server/logServers/findLogsSkip';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { cleanText } from '../../server/trueNas/plainText';
import { logSyslogPort, noTrueNasLogs, type LogServer, type TrueNasLogs } from '../../shared';
import { StepFailure } from '../jobContext';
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

/** The log servers of Fleet, with what the owner can have entered in TrueNAS for each: its address, or its name on the tailnet. */
const listWanted = (database: Reader) =>
  (readLogServers(database) ?? []).map((server) => {
    const known = database
      .select({ name: machine.name, tailnetName: machine.tailnetName })
      .from(machine)
      .where(eq(machine.id, server.machineId))
      .get();
    const hosts = [server.address, ...(known?.tailnetName ? [known.tailnetName] : [])];
    return {
      server,
      name: known?.name ?? server.address,
      host: `${server.address}:${logSyslogPort}`,
      isAt: (place: string) => hosts.some((host) => isSameHost(place, `${host}:${logSyslogPort}`)),
    };
  });

/** What is missing until TrueNAS sends its logs and audit logs to each log server. */
export async function planLogs(client: TrueNasClient, database: Reader): Promise<TrueNasLogs> {
  const skip = findLogsSkip(database);
  if (skip) return withProblem(skip);
  let syslog: z.infer<typeof syslogSchema>;
  try {
    syslog = await readSyslog(client);
  } catch (error) {
    // The rest of the setup does not need it.
    if (error instanceof TrueNasError && error.kind === 'answer') return withProblem(error.message);
    throw error;
  }
  const { syslogservers: places, syslog_audit: isAuditSent } = syslog;
  if (!places) return withProblem('This TrueNAS is older than 25.10 and can send its logs to only one server');
  const wanted = listWanted(database);
  const servers: TrueNasLogs['servers'] = [];
  const problems: string[] = [];
  const taken = places.map(({ host }) => cleanText(host, longestHost)).join(' and ');
  let freePlaces = mostPlaces - places.length;
  for (const { name, host, isAt } of wanted) {
    const place = places.find((one) => isAt(one.host));
    if (place && place.transport !== transport) {
      problems.push(
        `TrueNAS sends to ${name} over ${cleanText(place.transport, longestHost)}, and the log server accepts only ${transport}. Fleet does not change a server that is already set there`,
      );
    } else if (place) servers.push({ name, host: cleanText(place.host, longestHost), isThere: true });
    else if (freePlaces > 0) {
      servers.push({ name, host, isThere: false });
      freePlaces -= 1;
    } else {
      problems.push(
        `TrueNAS has no room for ${name}. It accepts ${mostPlaces} servers, and Fleet does not replace any that were set before: ${taken}`,
      );
    }
  }
  return {
    servers,
    others: places
      .filter(({ host }) => !wanted.some(({ isAt }) => isAt(host)))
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
  try {
    await client.call('system.advanced.update', [
      { ...(added.length > 0 && { syslogservers: [...places, ...added] }), syslog_audit: true },
    ]);
  } catch (error) {
    if (!(error instanceof TrueNasError) || error.kind === 'answer') throw error;
    throw new StepFailure(
      `${error.message}. TrueNAS may already have the log servers: "System > Advanced Settings" there shows it under "Syslog"`,
    );
  }
}

const sessionsSchema = z.array(z.object({ id: z.uuid() })).length(1);
/** Few, because TrueNAS counts logins. The connection to a log server can need a minute. */
const proofPauses = [2000, 10_000, 30_000, 60_000];
const arrivalMilliseconds = 5000;
const searchedMilliseconds = 10 * 60_000;
const mostAnswerBytes = 1024 * 1024;

interface Arrival {
  /** The names of those that have no line of this TrueNAS. */
  silent: string[];
  /** Why Fleet does not know it for the others, as sentences. */
  unknown: string[];
}

/**
 * Looks for a line of this TrueNAS on each of the servers. Each login of Fleet is a line of the audit log with the ID of
 * its session, which no other system can have. Nothing that goes wrong here stops the job, because the step after it
 * deletes the key of the administrator.
 */
export async function lookForLines(context: SetupContext, servers: TrueNasLogs['servers']): Promise<Arrival> {
  const { database, settings, signal, protectSecret } = context;
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') {
    return {
      silent: [],
      unknown: ['Fleet did not check for a line, because it cannot decrypt the log server tokens'],
    };
  }
  const { readToken } = saved.access;
  protectSecret(readToken);
  const sessions: string[] = [];
  let loginProblem = '';
  let waiting: { name: string; server: LogServer; problem: string | null }[] = listWanted(database)
    .filter(({ name }) => servers.some((one) => one.name === name))
    .map(({ name, server }) => ({ name, server, problem: null }));
  for (const pause of proofPauses) {
    await wait(pause, undefined, { signal });
    try {
      sessions.push(await readSession(context));
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof StepFailure)) throw error;
      // Another try follows after a pause, which also ends the minute in which TrueNAS counts logins.
      loginProblem = error.message;
    }
    if (sessions.length === 0) continue;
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
      waiting.map(async (one) => ({ ...one, ...(await ask(() => queryLogs(one.server, readToken, question))) })),
    );
    waiting = answers.filter(({ hasLine }) => !hasLine);
    if (waiting.length === 0) break;
  }
  if (sessions.length === 0) {
    return { silent: [], unknown: [`Fleet could not check whether a line arrived. ${loginProblem}`] };
  }
  return {
    silent: waiting.filter(({ problem }) => problem === null).map(({ name }) => name),
    unknown: waiting.flatMap(({ name, problem }) => (problem ? [`Fleet could not check on ${name}. ${problem}`] : [])),
  };
}

async function ask(query: () => ReturnType<typeof queryLogs>): Promise<{ hasLine: boolean; problem: string | null }> {
  try {
    return { hasLine: (await query()).rows.length > 0, problem: null };
  } catch (error) {
    if (error instanceof VictoriaLogsError) return { hasLine: false, problem: error.message };
    throw error;
  }
}

/** Logs in once more, and gives the ID of that session. */
const readSession = (context: SetupContext) =>
  withTemporaryKey(context, async (client) => {
    const [session] = await askFor(client, 'auth.sessions', sessionsSchema, [[['current', '=', true]]]);
    if (!session) throw new TrueNasError('answer', "TrueNAS does not report which session is Fleet's");
    return session.id;
  });
