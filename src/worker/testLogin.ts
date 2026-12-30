import { eq } from 'drizzle-orm';
import { machine } from '../server/database/schema';
import { setupJobTypeOf } from '../server/jobs/setupPlan';
import { isUsable, setAccessStatus } from '../server/ssh/access';
import { StepFailure, succeeded, type Step } from './jobContext';
import { readJobAccess } from './readHostKey';
import { checkMachine } from './setUpMachine/checkMachine';
import { checkNode } from './setUpProxmoxNode/checkNode';
import { loginWithOf, readLogin } from './setUpMachine/login';
import { waitForPort, writeSshFiles } from './ssh';

/** Logs in once as a setup would, and checks the machine. Leaves nothing on it, not even Fleet's key. */
export const testLogin: Step = async (context) => {
  const access = readJobAccess(context);
  const login = readLogin(context);
  if (!login) throw new StepFailure('The login is no longer there. Enter it again');
  const target = context.database
    .select({ kind: machine.kind })
    .from(machine)
    .where(eq(machine.id, access.machineId))
    .get();
  const isNode = target && setupJobTypeOf(target.kind) === 'set_up_proxmox_node';
  const check = isNode ? checkNode : checkMachine;
  const files = writeSshFiles(context, access);
  await waitForPort(context, access);
  try {
    await check(context, { access, files, sudoPassword: login.sudoPassword }, loginWithOf(login));
  } catch (error) {
    // The row says whether Fleet's own ed25519 key works, and the failure of another login does not change that.
    const isOwnKey = login.method === 'fleet_key' && login.keyType === 'ed25519';
    const hasOtherHostKey = error instanceof StepFailure && error.reason === 'host_key_changed';
    if (isUsable(access) && !isOwnKey && !hasOtherHostKey) {
      setAccessStatus(context.database, access.id, access.status);
    }
    throw error;
  }
  if (access.status === 'refused') setAccessStatus(context.database, access.id, 'untested');
  context.log(`The login as ${access.username} works, and Fleet can set up this machine`);
  return succeeded;
};
