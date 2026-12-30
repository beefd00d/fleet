import { setAccessStatus } from '../server/ssh/access';
import { StepFailure, succeeded, type Step } from './jobContext';
import { readJobAccess } from './readHostKey';
import { checkMachine } from './setUpMachine/checkMachine';
import { loginWithOf, readLogin } from './setUpMachine/login';
import { waitForPort, writeSshFiles } from './ssh';

/** Logs in once as a setup would, and checks the machine. Leaves nothing on it, not even Fleet's key. */
export const testLogin: Step = async (context) => {
  const access = readJobAccess(context);
  const login = readLogin(context);
  if (!login) throw new StepFailure('The login is no longer there. Enter it again');
  const files = writeSshFiles(context, access);
  await waitForPort(context, access);
  try {
    await checkMachine(context, { access, files, sudoPassword: login.sudoPassword }, loginWithOf(login));
  } catch (error) {
    // The row is about Fleet's key, which a refused password says nothing about.
    if (login.method !== access.method) setAccessStatus(context.database, access.id, access.status);
    throw error;
  }
  context.log(`The login as ${access.username} works, and Fleet can set up this machine`);
  return succeeded;
};
