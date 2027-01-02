import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { findDeployProblem } from '../../server/logServers/findLogProblem';
import { findTailnetIpv4, logServerAccess, readLogServers, saveLogServer } from '../../server/logServers/logServers';
import { logGatewayPort, mostLogServers, type LogServer } from '../../shared';
import { runPlaybook } from '../ansible';
import { StepFailure, succeededWith, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn } from '../setUpMachine/login';
import { readVariables } from '../setUpMachine/variables';
import { findGatewayProblem } from './logGateway';
import { withSecretFile } from './secretFile';

const tokenBytes = 32;
/** The role copies it to where only root can read it. */
const tokenFile = '/run/fleet/log-server-tokens';
const lookPauseMilliseconds = 5000;
const mostGatewayLooks = 24;

/** The same two for both log servers. Made once, because every machine and both servers have them. */
function readTokens({ settings, protectSecret }: JobContext) {
  const saved = logServerAccess.read(settings);
  if (saved.state === 'unreadable') throw new StepFailure('The log server tokens cannot be decrypted');
  if (saved.state === 'set') {
    protectSecret(saved.access.readToken);
    protectSecret(saved.access.writeToken);
    return saved.access;
  }
  const access = {
    readToken: randomBytes(tokenBytes).toString('hex'),
    writeToken: randomBytes(tokenBytes).toString('hex'),
  };
  protectSecret(access.readToken);
  protectSecret(access.writeToken);
  const result = logServerAccess.save(settings, access);
  if (!result.ok) throw new StepFailure(result.problem);
  return access;
}

/** With the address that every machine gets, so what works here works for them too. */
async function waitForGateway({ signal }: JobContext, server: LogServer, tokens: ReturnType<typeof readTokens>) {
  let problem: string | null = null;
  for (let look = 0; look < mostGatewayLooks; look += 1) {
    problem = await findGatewayProblem(server, tokens, signal);
    if (!problem) return;
    await wait(lookPauseMilliseconds, undefined, { signal });
  }
  throw new StepFailure(
    `${problem}. The log server was started, but no machine sends to it. The Tailscale policy must let tag:fleet reach it on tcp:${logGatewayPort}`,
  );
}

export const deployLogServer: Step = async (context) => {
  const { database, settings, job, log } = context;
  const machineId = job.machineId ?? '';
  const target = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get();
  const address = findTailnetIpv4(database, machineId);
  if (!target?.name || !address) throw new StepFailure('This machine is not on the tailnet');
  // Again, because the list and the roles can have changed while the job waited.
  const problem = findDeployProblem(database, machineId, settings, { isStarted: true });
  if (problem) throw new StepFailure(problem);
  const tokens = readTokens(context);
  const wayIn = openWayIn(context);
  const content = `read ${tokens.readToken}\nwrite ${tokens.writeToken}`;
  const { skipNote } = await withSecretFile(context, wayIn, { path: tokenFile, content }, () =>
    runPlaybook(context, {
      ...wayIn,
      playbook: 'machine.yml',
      tags: ['log_server'],
      variables: { ...readVariables(context, wayIn.access), fleet_log_server_token_file: tokenFile },
    }),
  );
  if (skipNote) throw new StepFailure(skipNote);
  const server = { machineId, address, port: logGatewayPort };
  await waitForGateway(context, server, tokens);
  log('Each token works only for its own purpose, and nothing responds without a token');
  const isNew = !readLogServers(database)?.some((one) => one.machineId === machineId);
  await saveFinding(context, (transaction) => {
    saveLogServer(transaction, server);
    const message = `${isNew ? 'Became' : 'Installed again as'} a log server`;
    recordEvent(transaction, { machineId, type: 'log_server_ready', message, actor: 'fleet' });
  });
  return succeededWith(
    (readLogServers(database)?.length ?? 0) < mostLogServers
      ? 'Ready. Now set up the second log server, in Settings > Integrations. Use "Send from all machines" after that'
      : 'Ready. Now use "Send from all machines" in Settings > Integrations',
  );
};
