import { and, eq } from 'drizzle-orm';
import { sshAccess } from '../../server/database/schema';
import { recordEvent } from '../../server/events/events';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { findFirstLoginProblem } from '../../server/ssh/publicSsh';
import { StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { openWayIn, proveAdminLogin, readFromMachine, type WayIn } from '../setUpMachine/login';

const undoUnit = 'fleet-first-login-undo';
const undoMinutes = 5;

/** Runs the rest of the input as root, with the name from the first line as `$1`. The name is never part of a command. */
const asRootAbout = `sh -c 'IFS= read -r user && exec sudo -n sh -s -- "$user"'`;

/** A past date refuses every kind of login, also with a key. The password is locked too, as `install.sh` advises. */
const turnOff = `
set -eu
user=$1
is_off() { expiry=$(getent shadow "$user" | cut -d: -f8); [ -n "$expiry" ] && [ "$expiry" -le "$(($(date +%s) / 86400))" ]; }
if ! getent passwd "$user" > /dev/null; then echo result=missing; exit 0; fi
if [ "$(id -u "$user")" = 0 ] || [ "$(id -u "$user")" = "$(id -u "$SUDO_USER")" ]; then echo result=needed; exit 0; fi
if is_off; then echo result=off; exit 0; fi
unlock=--unlock
case "$(getent shadow "$user" | cut -d: -f2)" in '!'*) unlock= ;; esac
systemctl stop ${undoUnit}.timer 2> /dev/null || true
systemctl reset-failed ${undoUnit}.service 2> /dev/null || true
systemd-run --quiet --unit=${undoUnit} --on-active=${undoMinutes}min --timer-property=AccuracySec=1s \\
  usermod $unlock --expiredate "$expiry" "$user"
usermod --lock --expiredate 1 "$user"
echo result=armed
`;

/** Also when the user was off already, because a job that was cut off can have left its undo armed. */
const keepOff = `
set -eu
user=$1
systemctl stop ${undoUnit}.timer 2> /dev/null || true
expiry=$(getent shadow "$user" | cut -d: -f8)
if [ -n "$expiry" ] && [ "$expiry" -le "$(($(date +%s) / 86400))" ]; then echo result=off; fi
`;

async function runAbout(context: JobContext, wayIn: WayIn, username: string, script: string) {
  const { output, problems } = await readFromMachine(context, wayIn, asRootAbout, `${username}\n${script}`);
  return { result: /^result=(\w+)$/m.exec(output)?.[1], problems };
}

/** Turns off the user that a setup began with, after Fleet has proven that it does not need it. */
export const turnOffFirstLogin: Step = async (context) => {
  const { database, job, log, settings } = context;
  const { firstLogin: username = '' } = jobParametersSchema.parse(job.parameters);
  const machineId = job.machineId ?? '';
  const problem = findFirstLoginProblem(database, { machineId, username }, settings);
  if (problem) throw new StepFailure(problem);
  const wayIn = openWayIn(context);
  log(`Fleet has to get in as ${wayIn.access.username} with sudo before it turns off ${username}`);
  await proveAdminLogin(context, wayIn, wayIn.access);

  const { result, problems } = await runAbout(context, wayIn, username, turnOff);
  switch (result) {
    case 'missing':
      log(`There is no user ${username} on this machine any more`);
      break;
    case 'needed':
      throw new StepFailure(
        `${username} is root or ${wayIn.access.username} under another name, so turning it off would lock you out. Nothing was changed`,
      );
    case 'armed':
      log(
        `${username} is turned off. The machine turns it on again in ${undoMinutes} minutes, unless Fleet can still log in`,
      );
      break;
    case 'off':
      log(`${username} was turned off already`);
      break;
    default:
      throw new StepFailure(`${username} could not be turned off. ${problems}`);
  }
  if (result !== 'missing') await keepTurnedOff(context, wayIn, username);
  database.transaction((transaction) => {
    transaction
      .delete(sshAccess)
      .where(and(eq(sshAccess.machineId, machineId), eq(sshAccess.username, username)))
      .run();
    const message = `${username}, the user of the first login, is turned off`;
    recordEvent(transaction, { machineId, type: 'login_turned_off', message, actor: 'fleet' });
  });
  return succeeded;
};

async function keepTurnedOff(context: JobContext, wayIn: WayIn, username: string) {
  try {
    await proveAdminLogin(context, wayIn, wayIn.access);
  } catch (error) {
    if (!(error instanceof StepFailure)) throw error;
    throw new StepFailure(`${error.message}. So the machine turns ${username} on again within ${undoMinutes} minutes`);
  }
  const { result, problems } = await runAbout(context, wayIn, username, keepOff);
  if (result !== 'off') throw new StepFailure(`The machine has turned ${username} on again. ${problems}`);
  context.log(`${username} stays turned off. To turn it on again: sudo usermod --unlock --expiredate '' ${username}`);
}
