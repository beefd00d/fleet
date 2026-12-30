import {
  findAccess,
  isUsable,
  listAccess,
  readAccess,
  rootUser,
  saveAccess,
  setAccessStatus,
} from '../../server/ssh/access';
import { fleetSshPort } from '../../shared';
import { succeeded, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { doesPortAnswer } from '../ssh';
import { openWayIn, proveAdminLogin } from './login';
import { runRoles } from './runRoles';

/** How Fleet logs in from here on: the same machine, as the admin user, on the port that only the role `sshd` opens. */
function describeAdminWay({ settings }: JobContext, { machineId, host }: { machineId: string; host: string }) {
  return { machineId, host, port: fleetSshPort, username: settings.FLEET_ADMIN_USER ?? '' };
}

/**
 * An earlier try can have closed root without living long enough to save that. The role opens its port and closes root in
 * one change, so an answer there says which login to use, and no refused one brings Fleet closer to a ban.
 */
async function continueAsAdmin(context: JobContext) {
  const wayIn = openWayIn(context);
  const adminWay = describeAdminWay(context, wayIn.access);
  const known = findAccess(context.database, adminWay);
  if (!known || known.id === wayIn.access.id || !isUsable(known)) return;
  if (await doesPortAnswer(context, known)) await proveAdminLogin(context, wayIn, adminWay);
}

/** Creates the admin user, then lets nobody else in. */
export const secureSsh: Step = async (context) => {
  await continueAsAdmin(context);
  const wayIn = await runRoles(context, 'user');
  const { id, hostKey } = wayIn.access;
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
    if (wasRefused && !context.signal.aborted && !(await doesPortAnswer(context, adminWay))) {
      await saveFinding(context, (transaction) => {
        const admin = findAccess(transaction, adminWay);
        if (admin) setAccessStatus(transaction, admin.id, 'untested');
      });
    }
    throw error;
  }
  // Every way as root, because an earlier try can have ended before it could note this.
  await saveFinding(context, (transaction) =>
    listAccess(transaction, adminWay.machineId)
      .filter(({ username }) => username === rootUser)
      .forEach((access) => setAccessStatus(transaction, access.id, 'refused')),
  );
  await proveAdminLogin(context, wayIn, adminWay);
  return succeeded;
};
