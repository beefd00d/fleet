import { readMainRoleCode } from '../server/machines/mainRole';
import { isUsable, setAccessStatus } from '../server/ssh/access';
import { isProxmoxNode } from '../shared';
import { StepFailure, succeeded, type Step } from './jobContext';
import { readJobAccess } from './readHostKey';
import { checkMachine } from './setUpMachine/checkMachine';
import { checkNode } from './setUpProxmoxNode/checkNode';
import { loginWithOf, readFirstLogin, sudoPasswordOf } from './setUpMachine/login';
import { waitForPort, writeSshFiles } from './ssh';

/** Logs in once as a setup would, and checks the machine. Leaves nothing on it, not even Fleet's key. */
export const testLogin: Step = async (context) => {
  const access = readJobAccess(context);
  const login = readFirstLogin(context, access);
  if (!login) throw new StepFailure('The login is no longer there. Enter it again');
  const isNode = isProxmoxNode(readMainRoleCode(context.database, access.machineId));
  const check = isNode ? checkNode : checkMachine;
  const files = writeSshFiles(context, access);
  await waitForPort(context, access);
  try {
    await check(context, { access, files, sudoPassword: sudoPasswordOf(login, access) }, loginWithOf(login));
  } catch (error) {
    // The row says whether Fleet can log in alone, and the failure of another login does not change that.
    const isOwnLogin =
      login.method === 'tailscale_ssh' || (login.method === 'fleet_key' && login.keyType === 'ed25519');
    const hasOtherHostKey = error instanceof StepFailure && error.reason === 'host_key_changed';
    if (isUsable(access) && !isOwnLogin && !hasOtherHostKey) {
      setAccessStatus(context.database, access.id, access.status);
    }
    throw error;
  }
  if (access.status === 'refused') setAccessStatus(context.database, access.id, 'untested');
  context.log(`The login as ${access.username} works, and Fleet can set up this machine`);
  return succeeded;
};
