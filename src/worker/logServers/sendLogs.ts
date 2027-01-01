import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { queryLogs, quoteForLogsQl, VictoriaLogsError } from '../../server/integrations/victoriaLogs';
import { findLogsSkip } from '../../server/logServers/findLogsSkip';
import { logServerAccess, readLogServers } from '../../server/logServers/logServers';
import { readMainRoleCode } from '../../server/machines/mainRole';
import { isOnTailnet } from '../../server/machines/tailnet';
import { isProxmoxNode, isSetupJob, logSignText, type LogServer } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, succeededWith, type JobContext, type Step } from '../jobContext';
import { openWayIn, runAsRoot, type WayIn } from '../setUpMachine/login';
import { readVariables } from '../setUpMachine/variables';
import { takesLogs } from './logGateway';

/** In memory on the machine. The role copies it to where vlagent reads it. */
const tokenFile = '/run/fleet/log-write-token';
const endOfToken = 'END_OF_TOKEN';
const lookPauseMilliseconds = 3000;
/** The upload of the journal can need a minute until it goes on after a failure. */
const mostLooks = 40;
const lineMinutes = 10;
const mostAnswerBytes = 1024 * 1024;

const addressOf = ({ address, port }: LogServer) => `http://${address}:${port}`;

export function readLogTokens({ settings, protectSecret }: JobContext) {
  const saved = logServerAccess.read(settings);
  if (saved.state !== 'set') throw new StepFailure('The tokens of the log servers cannot be opened');
  protectSecret(saved.access.readToken);
  protectSecret(saved.access.writeToken);
  return saved.access;
}

/** The latest lines with this text. Null when the server does not answer. */
export async function readLines(
  { signal }: JobContext,
  server: LogServer,
  { readToken, text, mostRows }: { readToken: string; text: string; mostRows: number },
): Promise<string[] | null> {
  const now = Date.now();
  try {
    const { rows } = await queryLogs(server, readToken, {
      query: `_msg:${quoteForLogsQl(text)} | fields _msg`,
      from: new Date(now - lineMinutes * 60_000),
      until: new Date(now + 60_000),
      mostRows,
      mostBytes: mostAnswerBytes,
      signal,
    });
    return rows.map(({ _msg: message = '' }) => message);
  } catch (error) {
    if (error instanceof VictoriaLogsError) return null;
    throw error;
  }
}

/** Writes a line on the machine, and waits until each server has it. Gives the servers that did not get it in time. */
async function findServersWithoutLine(context: JobContext, wayIn: WayIn, servers: LogServer[], readToken: string) {
  const mark = `${logSignText} (test ${randomUUID()})`;
  const { code, problems } = await runAsRoot(context, wayIn, {
    script: `printf '%s\\n' '${mark}' | systemd-cat --identifier=fleet-log-test\n`,
  });
  if (code !== 0) throw new StepFailure(`The test line could not be written: ${problems}`);
  let waiting = servers;
  for (let look = 0; look < mostLooks && waiting.length > 0; look += 1) {
    await wait(lookPauseMilliseconds, undefined, { signal: context.signal });
    const found = await Promise.all(
      waiting.map(async (server) => ({
        server,
        hasLine: Boolean((await readLines(context, server, { readToken, text: mark, mostRows: 1 }))?.length),
      })),
    );
    waiting = found.filter(({ hasLine }) => !hasLine).map(({ server }) => server);
  }
  return waiting;
}

async function installSender(context: JobContext, servers: LogServer[]) {
  const { database, job, log } = context;
  const { readToken, writeToken } = readLogTokens(context);
  const wayIn = openWayIn(context);
  // Through the connection, never in arguments, which every user of the machine can see.
  const script = `umask 077\nmkdir -p /run/fleet\ncat > ${tokenFile} <<'${endOfToken}'\n${writeToken}\n${endOfToken}\n`;
  const { code, problems } = await runAsRoot(context, wayIn, { script });
  if (code !== 0) throw new StepFailure(`The token could not be put on the machine: ${problems}`);
  const variables = {
    ...readVariables(context, wayIn.access),
    fleet_log_servers: servers.map(addressOf),
    fleet_log_write_token_file: tokenFile,
  };
  const playbook = isProxmoxNode(readMainRoleCode(database, job.machineId ?? '')) ? 'proxmox.yml' : 'machine.yml';
  const { skipNote } = await runPlaybook(context, { ...wayIn, playbook, tags: ['logs'], variables });
  if (skipNote) throw new StepFailure(skipNote);
  const without = await findServersWithoutLine(context, wayIn, servers, readToken);
  if (without.length === 0) {
    log(`A test line arrived on ${servers.map(({ address }) => address).join(' and ')}`);
    return succeeded;
  }
  const names = without.map(({ address }) => address).join(' and ');
  if (without.length < servers.length) {
    return succeededWith(`The logs arrive, but not on ${names} yet. What is missing there waits on this machine`);
  }
  throw new StepFailure(
    `A test line did not arrive on ${names}. Look on the machine with: journalctl -u vlagent -u systemd-journal-upload`,
  );
}

const sendLogsNow: Step = async (context) => {
  const { database, job, signal } = context;
  const skip = findLogsSkip(database);
  if (skip) return skipped(skip);
  if (!isOnTailnet(database, job.machineId ?? '')) {
    return skipped('This machine is not on the tailnet, and logs are sent only there');
  }
  const servers = readLogServers(database) ?? [];
  const { writeToken } = readLogTokens(context);
  const answers = await Promise.all(servers.map((server) => takesLogs(server, writeToken, signal)));
  if (!answers.includes(true)) throw new StepFailure('No log server answers now, so nothing was changed');
  return installSender(context, servers);
};

/** Installs what sends the journal, and proves that a line arrives. */
export const sendLogs: Step = async (context) => {
  if (!isSetupJob(context.job.type)) return sendLogsNow(context);
  try {
    return await sendLogsNow(context);
  } catch (error) {
    // A log server that is away must not keep public SSH open, which a later step of the setup closes.
    if (!(error instanceof StepFailure)) throw error;
    return skipped(
      `${error.message}. The setup goes on without it. Use "Send from all machines" in Settings > Integrations later`,
    );
  }
};
