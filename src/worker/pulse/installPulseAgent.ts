import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { machine } from '../../server/database/schema';
import { readProxmoxToken } from '../../server/integrations/proxmoxAccess';
import { PulseError } from '../../server/integrations/pulse';
import { readPulseAccess, unreadablePulseProblem } from '../../server/integrations/pulseAccess';
import {
  createAgentToken,
  hasAgentReported,
  removeAgentToken,
  removeOldAgentTokens,
  saveProxmoxNode,
} from '../../server/integrations/pulseSetup';
import { findStepSkip } from '../../server/jobs/setupPlan';
import { readMainRoleCode } from '../../server/machines/mainRole';
import { offTailnetNote } from '../../server/machines/pulseUsage';
import { requestTask } from '../../server/schedules/schedules';
import { isProxmoxNode, proxmoxPanelPort, type PulseAccess } from '../../shared';
import { runPlaybook } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn, runAsRoot } from '../setUpMachine/login';
import { findTailnetHost } from '../setUpMachine/tailnet';
import { readVariables } from '../setUpMachine/variables';

/** In memory on the machine. The role copies it to where the agent reads it. */
const tokenFile = '/run/fleet/pulse-token';
const endOfToken = 'END_OF_TOKEN';
const lookPauseMilliseconds = 5000;
/** An agent reports every 30 seconds, and Tailscale makes a certificate at the first request. */
const mostLooks = 24;

const certificateScript = `
file=/etc/pve/local/pveproxy-ssl.pem
[ -e "$file" ] || file=/etc/pve/local/pve-ssl.pem
openssl x509 -in "$file" -noout -fingerprint -sha256
`;

const machineIdOf = ({ job }: JobContext) => job.machineId ?? '';

function readAccess({ settings, protectSecret }: JobContext): PulseAccess {
  const saved = readPulseAccess(settings);
  if (saved.state !== 'set') throw new StepFailure(unreadablePulseProblem);
  protectSecret(saved.access.readToken);
  protectSecret(saved.access.setupToken);
  return saved.access;
}

async function installAgent(context: JobContext, access: PulseAccess) {
  const { log, signal, protectSecret } = context;
  const machineId = machineIdOf(context);
  const asking = { access, signal };
  const wayIn = openWayIn(context);
  const { id, token } = await createAgentToken(asking, machineId);
  protectSecret(token);
  // Through the connection, never in arguments, which every user of the machine can see.
  const script = `umask 077\nmkdir -p /run/fleet\ncat > ${tokenFile} <<'${endOfToken}'\n${token}\n${endOfToken}\n`;
  try {
    const { code, problems } = await runAsRoot(context, wayIn, { script });
    if (code !== 0) throw new StepFailure(`The token could not be put on the machine: ${problems}`);
  } catch (error) {
    // Cancelling the job must not leave it behind.
    await removeAgentToken({ access, signal: new AbortController().signal }, id).catch(() =>
      log('The new token could not be removed from Pulse. Remove it there, under Settings > API Tokens'),
    );
    throw error;
  }
  const variables = {
    ...readVariables(context, wayIn.access),
    fleet_pulse_url: access.agentAddress,
    fleet_pulse_token_file: tokenFile,
  };
  // From here on the agent can have the new token or still the old one, so a failure leaves both. The next success removes the others.
  const { skipNote } = await runPlaybook(context, { ...wayIn, tags: ['pulse_agent'], variables });
  if (skipNote) throw new StepFailure(skipNote);
  await waitForReport(context, access, id);
  await removeOldAgentTokens(asking, machineId, id);
}

/** Not yet, also when Pulse did not answer this time. */
async function hasReported(asking: Parameters<typeof hasAgentReported>[0], tokenId: string) {
  try {
    return await hasAgentReported(asking, tokenId);
  } catch (error) {
    if (error instanceof PulseError && !error.wasRefused) return false;
    throw error;
  }
}

async function waitForReport({ log, signal }: JobContext, access: PulseAccess, tokenId: string) {
  for (let look = 0; look < mostLooks; look += 1) {
    if (await hasReported({ access, signal }, tokenId)) {
      log("Pulse has received the agent's first report");
      return;
    }
    await wait(lookPauseMilliseconds, undefined, { signal });
  }
  throw new StepFailure(
    'The agent is running, but Pulse has received no report from it. Check it on the machine with: journalctl -u pulse-agent',
  );
}

/** Pulse reads a node and its guests through the API of Proxmox, so nothing is installed there. */
async function addProxmoxNode(context: JobContext, access: PulseAccess) {
  const { database, settings, log, signal, protectSecret } = context;
  const machineId = machineIdOf(context);
  const host = findTailnetHost(context);
  if (!host) return skipped(offTailnetNote);
  const token = readProxmoxToken(settings, machineId);
  if (!token) throw new StepFailure('Fleet has no API token for this node. Run its setup again from the Jobs tab');
  protectSecret(token.secret);
  const { output, problems } = await runAsRoot(context, openWayIn(context), { script: certificateScript });
  const fingerprint = /=((?:[0-9A-F]{2}:){31}[0-9A-F]{2})\s*$/i.exec(output)?.[1];
  if (!fingerprint) throw new StepFailure(`The node's certificate could not be read: ${problems}`);
  const name = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name;
  const result = await saveProxmoxNode(
    { access, signal },
    {
      name: name ?? host,
      host: `https://${host}:${proxmoxPanelPort}`,
      ...token,
      fingerprint: fingerprint.replaceAll(':', '').toLowerCase(),
    },
  );
  log(`${result === 'added' ? 'Added' : 'Updated'} the node in Pulse, which reads it at ${host}`);
  return succeeded;
}

/** Makes Pulse watch the machine: with an agent, or through the API of a Proxmox node. */
export const connectToPulse: Step = async (context) => {
  const { database, settings } = context;
  const machineId = machineIdOf(context);
  const skipNote = findStepSkip('pulse', database, settings, machineId);
  if (skipNote) return skipped(skipNote);
  if (!findTailnetHost(context)) return skipped(offTailnetNote);
  const access = readAccess(context);
  try {
    const result = isProxmoxNode(readMainRoleCode(database, machineId))
      ? await addProxmoxNode(context, access)
      : await installAgent(context, access).then(() => succeeded);
    await saveFinding(context, (transaction) =>
      requestTask(transaction, { taskKey: 'pulse_read', machineId: null, actor: 'fleet' }),
    );
    return result;
  } catch (error) {
    if (error instanceof PulseError) throw new StepFailure(error.message);
    throw error;
  }
};

export const installPulseAgent = { steps: { pulse: connectToPulse } };
