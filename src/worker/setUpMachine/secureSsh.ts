import {
  findAccess,
  isTailscaleSsh,
  isUsable,
  listAccess,
  readAccess,
  rootUser,
  saveAccess,
  setAccessStatus,
} from '../../server/ssh/access';
import { fleetSshPort, type SshAccessStatus } from '../../shared';
import { succeeded, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { probePort, waitForPort } from '../ssh';
import { openWayIn, proveAdminLogin } from './login';
import { runRoles } from './runRoles';

/** How Fleet logs in from here on: the same machine, as the admin user, on the port that only the role `sshd` opens. */
function describeAdminWay({ settings }: JobContext, { machineId, host }: { machineId: string; host: string }) {
  return { machineId, host, port: fleetSshPort, username: settings.FLEET_ADMIN_USER ?? '' };
}

/**
 * Finds out how far an earlier try got. It can have been cut off just before or just after root was closed, and guessing
 * wrong costs a refused login. Only a refused connection says that the role has not opened its port, and only while the
 * port of the first login answers: without it the SSH server can be down, or the machine has banned Fleet. Silence says
 * nothing, because a firewall of the provider can block that port on a machine where root is closed already.
 */
async function continueEarlierTry(context: JobContext) {
  const wayIn = openWayIn(context);
  const adminWay = describeAdminWay(context, wayIn.access);
  const admin = findAccess(context.database, adminWay);
  if (!admin || !isUsable(admin)) return;
  const isChosen = admin.id === wayIn.access.id;
  if (isChosen && admin.status === 'working') return;
  const firstWay = listAccess(context.database, admin.machineId).find(
    (access) => access.id !== admin.id && access.host === admin.host && isUsable(access),
  );
  // In this order, so that a server that starts in between is not taken for one without the admin user's port.
  const firstAnswer = firstWay && (await probePort(firstWay.host, firstWay.port, context.signal));
  const answer = await probePort(admin.host, admin.port, context.signal);
  if (firstAnswer === 'open' && answer === 'refused') {
    await saveFinding(context, (transaction) => setAccessStatus(transaction, admin.id, 'untested'));
    return;
  }
  if (answer !== 'open') await waitForPort(context, admin);
  if (!isChosen) await proveAdminLogin(context, wayIn, adminWay);
}

/** Creates the admin user, then lets nobody else in. */
export const secureSsh: Step = async (context) => {
  await continueEarlierTry(context);
  const wayIn = await runRoles(context, 'user');
  const { id, host, port, hostKey } = wayIn.access;
  const adminWay = describeAdminWay(context, wayIn.access);
  // Before root is closed, because Fleet can be stopped at any moment after that, and this is then the only way in.
  await saveFinding(context, (transaction) => {
    if (findAccess(transaction, adminWay)?.status !== 'working') {
      saveAccess(transaction, adminWay, { method: 'fleet_key', status: 'unreachable', hostKey });
    }
  });
  try {
    await runRoles(context, 'sshd');
  } catch (error) {
    // The role stops with root still open when the admin user is refused. The owner then has to send a login again.
    const wasRefused = readAccess(context.database, id)?.status === 'refused';
    const isRootOpen = async () =>
      (await probePort(host, port, context.signal)) === 'open' &&
      (await probePort(host, adminWay.port, context.signal)) === 'refused';
    if (wasRefused && !context.signal.aborted && (await isRootOpen())) {
      await saveFinding(context, (transaction) => {
        const admin = findAccess(transaction, adminWay);
        if (admin) setAccessStatus(transaction, admin.id, 'untested');
      });
    }
    throw error;
  }
  // Every way as root, because an earlier try can have ended before it could note this.
  const rootWays = listAccess(context.database, adminWay.machineId).filter(({ username }) => username === rootUser);
  const setRootStatus = (isTailscale: boolean, status: SshAccessStatus) =>
    saveFinding(context, (transaction) =>
      rootWays
        .filter((access) => isTailscaleSsh(transaction, access) === isTailscale)
        .forEach((access) => setAccessStatus(transaction, access.id, status)),
    );
  await setRootStatus(false, 'refused');
  await proveAdminLogin(context, wayIn, adminWay);
  // Tailscale SSH still lets root in. But from now on Fleet comes with its own key, and does not need the rule in the
  // Tailscale policy.
  await setRootStatus(true, 'untested');
  return succeeded;
};
