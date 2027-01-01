import { setTimeout as wait } from 'node:timers/promises';
import { eq } from 'drizzle-orm';
import { machine, machineAddress } from '../../server/database/schema';
import { dokploySetupAccess } from '../../server/dokploy/dokployAccess';
import { unreadableKeysProblem } from '../../server/dokploy/dokployKeys';
import {
  findTailnetAddress,
  offTailnetNote,
  readRegistration,
  saveRegistration,
} from '../../server/dokploy/registration';
import { changeDokploy, DokployError, type DokployServer, type DokploySshKey } from '../../server/integrations/dokploy';
import { fingerprintOf } from '../../server/ssh/fingerprint';
import { findStepSkip } from '../../server/jobs/setupPlan';
import { fleetSshPort } from '../../shared';
import { runPlaybook, type Variables } from '../ansible';
import { skipped, StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { openWayIn } from '../setUpMachine/login';
import { readVariables } from '../setUpMachine/variables';

type Dokploy = ReturnType<typeof changeDokploy>;

/** Of the pair that Dokploy makes for Fleet, once for all machines. */
const keyName = 'Fleet';
const publicKeyPattern = /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/]+=*( [^\r\n]*)?$/;
const lookPauseMilliseconds = 5000;
/** After its setup a container of Dokploy can need a moment. */
const looksAfterSetup = 3;
/** When the setup did not end in time. Dokploy goes on with it. */
const looksWhileSettingUp = 60;
const cannotLogInStatus = 400;

const nameServers = (servers: readonly DokployServer[]) =>
  servers.map(({ name, ipAddress }) => `${name || 'one without a name'} (${ipAddress})`).join(' and ');

/**
 * The server that is this machine: with its address, or the one that it was before its address changed. Also one that a job made
 * that was cut off, and one that the owner added. Never guesses between two.
 */
function findServer(
  { database, job }: JobContext,
  servers: readonly DokployServer[],
  address: string,
): DokployServer | undefined {
  const saved = readRegistration(database, job.machineId ?? '');
  const addressesInUse = new Set(
    database
      .select({ address: machineAddress.address })
      .from(machineAddress)
      .where(eq(machineAddress.status, 'active'))
      .all()
      .map((row) => row.address),
  );
  const isEarlier = ({ serverId, ipAddress }: DokployServer) =>
    serverId === saved?.serverId && (ipAddress === saved.address || !addressesInUse.has(ipAddress));
  const found = servers.filter((server) => server.ipAddress === address || isEarlier(server));
  if (found.length > 1) {
    throw new StepFailure(
      `Dokploy has more than one server for this machine: ${nameServers(found)}. Remove the one that has no apps in Dokploy, then run this again`,
    );
  }
  return found[0];
}

/** Dokploy would fail at its first login, and Fleet does not change what the owner entered there. */
function refuseOtherLogin({ name, username, port }: DokployServer, adminUser: string) {
  if (username === adminUser && port === fleetSshPort) return;
  throw new StepFailure(
    `Dokploy has this machine as the server ${name}, but logs in as ${username} on port ${port}. Change it there to ${adminUser} on port ${fleetSshPort}, then run this again`,
  );
}

let lastKeySearch: Promise<unknown> = Promise.resolve();

/** One after the other, so that two machines at once do not make two keys. */
function findFleetKey(dokploy: Dokploy, log: JobContext['log']): Promise<DokploySshKey> {
  const search = async () => {
    const present = (await dokploy.listSshKeys()).find(({ name }) => name === keyName);
    if (present) return present;
    log(`Dokploy makes an SSH key called ${keyName}`);
    return dokploy.createSshKey(keyName);
  };
  const running = lastKeySearch.then(search);
  lastKeySearch = running.catch(() => undefined);
  return running;
}

/** The key with which Dokploy logs in to this server already, or else the one for all machines. */
async function chooseKey(dokploy: Dokploy, server: DokployServer | undefined, log: JobContext['log']) {
  const own = server?.sshKeyId
    ? (await dokploy.listSshKeys()).find(({ sshKeyId }) => sshKeyId === server.sshKeyId)
    : undefined;
  const key = own ?? (await findFleetKey(dokploy, log));
  if (!publicKeyPattern.test(key.publicKey))
    throw new StepFailure(`The SSH key ${key.name} in Dokploy is not one that Fleet knows`);
  return key;
}

/** What is missing, or null when Dokploy cannot log in to the machine. */
async function findMissingParts(dokploy: Dokploy, serverId: string): Promise<string[] | null> {
  try {
    return await dokploy.findServerProblems(serverId);
  } catch (error) {
    if (error instanceof DokployError && error.status === cannotLogInStatus) return null;
    throw error;
  }
}

async function setUp({ log, signal }: JobContext, dokploy: Dokploy, { serverId, ipAddress }: DokployServer) {
  log('Dokploy prepares the machine. This takes about a minute');
  const isEnded = (await dokploy.setUpServer(serverId)) === 'ended';
  const looks = isEnded ? looksAfterSetup : looksWhileSettingUp;
  let missing = await findMissingParts(dokploy, serverId);
  for (let look = 1; look < looks && missing?.length !== 0; look += 1) {
    await wait(lookPauseMilliseconds, undefined, { signal });
    missing = await findMissingParts(dokploy, serverId);
  }
  if (missing === null) {
    throw new StepFailure(
      `Dokploy cannot log in to the machine at ${ipAddress}. It needs Tailscale on both machines, and port ${fleetSshPort} over it`,
    );
  }
  if (missing.length > 0) {
    throw new StepFailure(
      `Dokploy did not finish the setup of the machine. Missing: ${missing.join(', ')}. Its own log is in Dokploy, under Remote Servers`,
    );
  }
}

async function register(context: JobContext, dokploy: Dokploy, address: string) {
  const { database, settings, job, log } = context;
  const { FLEET_ADMIN_USER: username } = settings;
  const machineId = job.machineId ?? '';
  const wayIn = openWayIn(context);
  const variables = readVariables(context, wayIn.access);
  const name = database.select({ name: machine.name }).from(machine).where(eq(machine.id, machineId)).get()?.name;
  if (!name || !username) throw new StepFailure('Fleet does not know the name of the machine or of your user');

  const present = findServer(context, await dokploy.listServers(), address);
  if (present) refuseOtherLogin(present, username);
  const { sshKeyId, publicKey } = await chooseKey(dokploy, present, log);
  const roleVariables: Variables = { ...variables, fleet_dokploy_public_key: publicKey };
  const { skipNote } = await runPlaybook(context, { ...wayIn, tags: ['dokploy_remote'], variables: roleVariables });
  if (skipNote) throw new StepFailure(skipNote);

  // Asked again, because the role takes minutes.
  let server = findServer(context, await dokploy.listServers(), address);
  if (!server) {
    server = await dokploy.createServer({
      name,
      address,
      port: fleetSshPort,
      username,
      sshKeyId,
    });
    log(`Added the machine to Dokploy at ${address}`);
  } else if (server.ipAddress !== address || server.sshKeyId !== sshKeyId) {
    const before = server.ipAddress;
    server = await dokploy.changeServer(server, { address, sshKeyId });
    log(
      before === address
        ? 'Gave the server in Dokploy its SSH key'
        : `Changed its address in Dokploy from ${before} to ${address}`,
    );
  } else {
    log(`Dokploy has the machine already, as the server ${server.name}`);
  }
  // Another run of Dokploy's setup would restart its agent for nothing.
  if ((await findMissingParts(dokploy, server.serverId))?.length !== 0) await setUp(context, dokploy, server);
  saveRegistration(database, machineId, {
    serverId: server.serverId,
    address,
    loginKey: `${publicKey.split(' ')[0]} ${fingerprintOf(publicKey)}`,
  });
  log('Dokploy has everything that it needs on the machine');
}

/** Makes the machine a server of Dokploy. Runs again without a change, also after it was cut off anywhere. */
export const registerInDokploy: Step = async (context) => {
  const { database, settings, job, signal, protectSecret } = context;
  const machineId = job.machineId ?? '';
  const skipNote = findStepSkip('dokploy', database, settings, machineId);
  if (skipNote) return skipped(skipNote);
  const address = findTailnetAddress(database, machineId);
  if (address === null) return skipped(offTailnetNote);
  const saved = dokploySetupAccess.read(settings);
  if (saved.state !== 'set') throw new StepFailure(unreadableKeysProblem);
  protectSecret(saved.access.key);
  try {
    await register(context, changeDokploy(saved.access, signal), address);
  } catch (error) {
    if (error instanceof DokployError) throw new StepFailure(error.message);
    throw error;
  }
  return succeeded;
};
