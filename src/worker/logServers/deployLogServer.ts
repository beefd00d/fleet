import { randomBytes } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { machine } from '../../server/database/schema';
import { dokploySetupAccess } from '../../server/dokploy/dokployAccess';
import { recordEvent } from '../../server/events/events';
import { changeDokploy, connectToDokploy, DokployError } from '../../server/integrations/dokploy';
import { findDeployProblem } from '../../server/logServers/findLogProblem';
import { findTailnetIpv4, logServerAccess, readLogServers, saveLogServer } from '../../server/logServers/logServers';
import { formatBytes, logGatewayPort, type LogServer } from '../../shared';
import { StepFailure, succeededWith, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn, runAsRoot } from '../setUpMachine/login';
import { describeCompose, describeGateway, gatewayFolder, mostLogBytes } from './composeFile';
import { findGatewayProblem } from './logGateway';

const projectName = 'Fleet logs';
const tokenBytes = 32;
const endOfFile = 'END_OF_GATEWAY';
const lookPauseMilliseconds = 5000;
/** The images have to be downloaded first. */
const mostDeployLooks = 120;
const mostGatewayLooks = 24;

/**
 * The address may be missing for a moment when Docker starts before Tailscale, and Docker never tries a port again. So it may use an address
 * that is not there yet.
 */
const prepareScript = (gatewayFile: string) => `
set -e
umask 077
command -v docker > /dev/null || { echo "Docker is not installed" >&2; exit 1; }
mkdir -p ${gatewayFolder}
cat > ${gatewayFolder}/auth.yml.new <<'${endOfFile}'
${gatewayFile}
${endOfFile}
mv ${gatewayFolder}/auth.yml.new ${gatewayFolder}/auth.yml
umask 022
echo 'net.ipv4.ip_nonlocal_bind = 1' > /etc/sysctl.d/60-fleet-log-server.conf
sysctl --quiet --load /etc/sysctl.d/60-fleet-log-server.conf
echo "{\\"diskBytes\\": $(df --output=size --block-size=1 /var/lib/docker | tail -n 1), \\"memoryBytes\\": $(awk '/^MemTotal:/ { printf "%d", $2 * 1024 }' /proc/meminfo)}"
`;
const sizeSchema = z.object({ diskBytes: z.int().positive(), memoryBytes: z.int().positive() });

/** The same two for both log servers. Made once, because every machine and both servers have them. */
function readTokens({ settings, protectSecret }: JobContext) {
  const saved = logServerAccess.read(settings);
  if (saved.state === 'unreadable') throw new StepFailure('The tokens of the log servers cannot be opened');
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

async function readSize(context: JobContext, script: string) {
  const { code, output, problems } = await runAsRoot(context, openWayIn(context), { script });
  const lastLine = output.trim().split('\n').at(-1) ?? '';
  let answer: unknown;
  try {
    answer = JSON.parse(lastLine);
  } catch {
    answer = null;
  }
  const size = sizeSchema.safeParse(answer);
  if (code !== 0 || !size.success) throw new StepFailure(`The machine could not be prepared: ${problems || lastLine}`);
  return size.data;
}

type Dokploy = ReturnType<typeof changeDokploy>;
type DokployReader = ReturnType<typeof connectToDokploy>;

/** The one from before is used again, also when a job was cut off right after it made one. */
async function findCompose(
  { dokploy, reader }: { dokploy: Dokploy; reader: DokployReader },
  { name, serverId }: { name: string; serverId: string },
) {
  const { services, unreadable } = await reader.listServices();
  const known = services.find((one) => one.kind === 'compose' && one.project.name === projectName && one.name === name);
  if (known) {
    if ((await reader.readPlace(known)).serverId === serverId) return known.id;
    throw new StepFailure(
      `Dokploy has a service "${name}" in the project "${projectName}" on another server. Delete it there, then start this again`,
    );
  }
  if (unreadable > 0)
    throw new StepFailure(
      'Dokploy has services that Fleet cannot read, so it does not know whether the log server is one',
    );
  const project = (await dokploy.listProjects()).find((one) => one.name === projectName);
  const environmentId =
    project?.environments[0]?.environmentId ?? (await dokploy.createProject(projectName)).environmentId;
  return (await dokploy.createCompose({ name, appName: 'fleet-logs', environmentId, serverId })).composeId;
}

async function deploy(context: JobContext, dokploy: Dokploy, composeId: string) {
  const { log, signal } = context;
  const before = new Set((await dokploy.listDeployments(composeId)).map(({ deploymentId }) => deploymentId));
  await dokploy.deployCompose(composeId);
  log('Dokploy downloads and starts the log server');
  for (let look = 0; look < mostDeployLooks; look += 1) {
    await wait(lookPauseMilliseconds, undefined, { signal });
    const [deployment] = (await dokploy.listDeployments(composeId)).filter(
      ({ deploymentId }) => !before.has(deploymentId),
    );
    if (deployment?.status === 'done') return;
    if (deployment && deployment.status !== 'running') {
      throw new StepFailure(
        `Dokploy could not start the log server. Its panel says why: project "${projectName}", Deployments`,
      );
    }
  }
  throw new StepFailure('Dokploy did not finish in 10 minutes. Look at its panel, then start this again');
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
  const { database, settings, job, log, signal, protectSecret } = context;
  const machineId = job.machineId ?? '';
  const target = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get();
  const address = findTailnetIpv4(database, machineId);
  if (!target?.name || !address) throw new StepFailure('This machine is not on the tailnet');
  // Again, because the list and the roles can have changed while the job waited.
  const problem = findDeployProblem(database, machineId, settings, { isStarted: true });
  if (problem) throw new StepFailure(problem);
  const saved = dokploySetupAccess.read(settings);
  if (saved.state !== 'set') throw new StepFailure('Dokploy is not connected to Fleet');
  protectSecret(saved.access.key);
  const dokploy = changeDokploy(saved.access, signal);
  try {
    const dokployServer = (await dokploy.listServers()).find(({ ipAddress }) => ipAddress === address);
    if (!dokployServer) {
      throw new StepFailure(
        `Dokploy does not know ${target.name} yet. Let the job "Prepare the machine for Dokploy" run for it first`,
      );
    }
    const tokens = readTokens(context);
    const size = await readSize(context, prepareScript(describeGateway(tokens)));
    const mostLogs = formatBytes(mostLogBytes(size.diskBytes));
    log(`The disk has ${formatBytes(size.diskBytes)}. The logs use at most ${mostLogs} of it, and at most 30 days`);
    const reader = connectToDokploy(saved.access, signal);
    const wanted = { name: `Log server ${target.name}`, serverId: dokployServer.serverId };
    const composeId = await findCompose({ dokploy, reader }, wanted);
    await dokploy.saveComposeFile(composeId, describeCompose({ address, ...size }));
    await deploy(context, dokploy, composeId);
    const server = { machineId, address, port: logGatewayPort };
    await waitForGateway(context, server, tokens);
    log('Each token does only its own work');
    const isNew = !readLogServers(database)?.some((one) => one.machineId === machineId);
    await saveFinding(context, (transaction) => {
      saveLogServer(transaction, server);
      const message = `${isNew ? 'Became' : 'Installed again as'} a log server`;
      recordEvent(transaction, { machineId, type: 'log_server_ready', message, actor: 'fleet' });
    });
    return succeededWith('Ready. Now use "Send from all machines" in Settings > Integrations');
  } catch (error) {
    if (error instanceof DokployError) throw new StepFailure(error.message);
    throw error;
  }
};
