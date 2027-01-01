import { and, eq } from 'drizzle-orm';
import { sshAccess } from '../../server/database/schema';
import type { Transaction } from '../../server/database/connection';
import { isDiskFull } from '../../server/disk';
import { recordEvent } from '../../server/events/events';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import { describeError } from '../../server/log';
import { findFirstLoginProblem } from '../../server/ssh/publicSsh';
import { turnLingeringOnCommand, turnOffOptions, turnOnCommand } from '../../server/ssh/userCommands';
import { jobDiskFullProblem } from '../../shared';
import { saveFinding } from '../saveFinding';
import { StepFailure, succeeded, type JobContext, type Step } from '../jobContext';
import { explainCutOff } from './explainCutOff';
import { openWayIn, proveAdminLogin, readFromMachine, type WayIn } from '../setUpMachine/login';

const undoMinutes = 5;
const undoLookSeconds = 15;
/** The undo begins this long before its time, so that it is done by then although the timer asks only now and then. */
const undoEarlySeconds = 20;

/** Runs the rest of the input as root, with the name from the first line as `$1`. The name is never part of a command. */
const asRootAbout = `sh -c 'IFS= read -r user && exec sudo -n sh -s -- "$user"'`;

/** One undo for each user, which survives a restart. `$1` is a name that `linuxUserSchema` allows. */
const undoOf = `
user=$1
unit=fleet-login-undo-$user
units=/etc/systemd/system
script=/var/lib/fleet/login-undo/$user
had_lingering=$script.had-lingering
deadline=$script.deadline
start_wait() {
  seconds=${undoMinutes * 60}
  running=$(cut -d. -f1 /proc/uptime)
  printf '%s %s %s\\n' "$(($(date +%s) + seconds))" "$(cat /proc/sys/kernel/random/boot_id)" "$((running + seconds))" > "$deadline"
}
is_off() {
  expiry=$(getent shadow "$user" | cut -d: -f8)
  shell=$(getent passwd "$user" | cut -d: -f7)
  [ -n "$expiry" ] && [ "$expiry" -le "$(($(date +%s) / 86400))" ] && [ "$shell" = /usr/sbin/nologin ]
}
`;

/**
 * With a past date the SSH server refuses the user, also with a key, and so does sudo. Tailscale SSH looks only at the
 * shell. The password is locked too. The same as `turnOffCommand`.
 */
const turnOff = `
set -eu${undoOf}
if ! getent passwd "$user" > /dev/null; then echo result=missing; exit 0; fi
if [ "$(id -u "$user")" = 0 ] || [ "$(id -u "$user")" = "$(id -u "$SUDO_USER")" ]; then echo result=needed; exit 0; fi
if is_off; then
  if [ -e "$script" ] && [ -e "$units/$unit.timer" ]; then
    start_wait
    systemctl enable --quiet "$unit.timer"
    systemctl restart "$unit.timer"
    sync
    echo result=armed
  else echo result=off; fi
  exit 0
fi
unlock=--unlock
rm -f "$had_lingering"
case "$(getent shadow "$user" | cut -d: -f2)" in '!'*) unlock= ;; esac
mkdir -p "$(dirname "$script")"
start_wait
# systemd counts the time of a timer again from every daemon-reload, so the timer only asks whether the time is over. The
# clock can be set, and the other one begins again with every start, so the earlier of both counts.
cat > "$script" << END
set -e
early=${undoEarlySeconds}
wall= boot= running=
read -r wall boot running < $deadline || true
case "\\$wall\\$running" in '' | *[!0-9]*) wall=0 running=0 ;; esac
now=\\$(cut -d. -f1 /proc/uptime)
[ "\\$boot" = "\\$(cat /proc/sys/kernel/random/boot_id)" ] || running=${undoMinutes * 60}
if [ "\\$((\\$(date +%s) + early))" -lt "\\$wall" ] && [ "\\$((now + early))" -lt "\\$running" ]; then exit 0; fi
usermod $unlock --expiredate '$expiry' --shell '$shell' $user
systemctl disable $unit.timer
rm -f $units/$unit.timer $units/$unit.service $script $deadline
systemctl stop $unit.timer
END
printf '[Service]\\nType=oneshot\\nExecStart=/bin/sh %s\\n' "$script" > "$units/$unit.service"
printf '[Timer]\\nOnActiveSec=1s\\nOnUnitInactiveSec=${undoLookSeconds}s\\nAccuracySec=1s\\n[Install]\\nWantedBy=timers.target\\n' > "$units/$unit.timer"
systemctl daemon-reload
systemctl enable --quiet "$unit.timer"
systemctl restart "$unit.timer"
systemctl is-active --quiet "$unit.timer"
sync
usermod ${turnOffOptions} "$user"
echo result=armed
`;

/** Says `off` only when no undo is left that could turn the user on later. */
const keepOff = `
set -eu${undoOf}
if [ -e "$units/$unit.timer" ]; then systemctl disable --quiet "$unit.timer"; fi
if systemctl is-active --quiet "$unit.timer"; then systemctl stop "$unit.timer"; fi
# The service is "activating" while it asks or undoes, because it ends by itself.
tries=0
until case "$(systemctl show -p ActiveState --value "$unit.service")" in inactive | failed) true ;; *) false ;; esac; do
  [ "$tries" -lt 10 ] || exit 1
  tries=$((tries + 1))
  sleep 1
done
if ! is_off; then echo result=on; exit 0; fi
rm -f "$units/$unit.timer" "$units/$unit.service" "$script" "$deadline"
systemctl daemon-reload
sync
echo result=off
`;

const stopTries = 10;

/**
 * Ends what the user still runs. The expiry keeps cron, `at` and the user's own systemd from starting anything again.
 *
 * Programs in a container are left alone, because the first user of an image often has the same number. So are services of the
 * machine with programs of this user: somebody with root set them up, and they would start again. Only the services that
 * start something for a login or a schedule of the user do not count as such.
 */
const stopPrograms = `
set -eu${undoOf}
number=$(id -u "$user")
if [ -e "/var/lib/systemd/linger/$user" ]; then
  mkdir -p "$(dirname "$had_lingering")"
  touch "$had_lingering"
  sync
  loginctl disable-linger "$user"
fi
if [ -e "$had_lingering" ]; then echo lingering=yes; fi
# Some versions fail when the user has no session.
loginctl terminate-user "$user" 2> /dev/null || true
tries=0
while true; do
  left=
  services=
  # 1 stands for none. Anything else must not look like it.
  processes=$(pgrep --ns 1 --nslist pid -U "$number") || [ $? = 1 ]
  for process in $processes; do
    case "$(ps -o stat= -p "$process")" in '' | Z*) continue ;; esac
    unit=$(ps -o unit= -p "$process" || true)
    case "$unit" in
      user@*.service | cron.service | atd.service | ssh.service | ssh@*.service | sshd*.service | tailscaled.service) ;;
      *.service) services="$services $unit"; continue ;;
    esac
    left="$left $process ($(ps -o comm= -p "$process" || true))"
    kill -KILL "$process" 2> /dev/null || true
  done
  if [ -z "$left" ]; then break; fi
  if [ "$tries" -ge ${stopTries} ]; then echo "These programs do not stop:$left" >&2; exit 1; fi
  tries=$((tries + 1))
  sleep 1
done
echo "services=$(printf '%s\\n' $services | sort -u | tr '\\n' ' ')"
echo result=stopped
`;

const cutOffText =
  'Fleet stopped in the middle. If the user was turned off, either the machine turns it on again by itself, at the latest ' +
  `${undoMinutes} minutes after the change, or it stays off for good, because the login of Fleet worked. ` +
  'Run the job again to finish\n';

export const explainCutOffTurnOff = (transaction: Transaction, jobId: string) =>
  explainCutOff(transaction, { jobId, key: 'turn_off_first_login', text: cutOffText });

async function runAbout(context: JobContext, wayIn: WayIn, username: string, script: string) {
  const { output, problems } = await readFromMachine(context, wayIn, asRootAbout, `${username}\n${script}`);
  return { result: /^result=(\w+)$/m.exec(output)?.[1], output, problems };
}

/** The connection can break after the machine has done what it was told. */
function explainLostAnswer(error: unknown, consequence: string): never {
  if (error instanceof StepFailure) throw new StepFailure(`${error.message}. ${consequence}`, error.reason);
  throw error;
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

  const { result, problems } = await runAbout(context, wayIn, username, turnOff).catch((error: unknown) =>
    explainLostAnswer(
      error,
      `If ${username} was turned off before that, the machine turns it on again within ${undoMinutes} minutes`,
    ),
  );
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
  if (result !== 'missing') {
    await keepTurnedOff(context, wayIn, { username, isUndoArmed: result === 'armed' });
    await stopWhatStillRuns(context, wayIn, username);
  }
  await saveFinding(context, (transaction) => {
    transaction
      .delete(sshAccess)
      .where(and(eq(sshAccess.machineId, machineId), eq(sshAccess.username, username)))
      .run();
    const message = `${username}, the user of the first login, ${result === 'missing' ? 'does not exist any more' : 'is turned off'}`;
    recordEvent(transaction, { machineId, type: 'login_turned_off', message, actor: 'fleet' });
  });
  return succeeded;
};

async function keepTurnedOff(
  context: JobContext,
  wayIn: WayIn,
  { username, isUndoArmed }: { username: string; isUndoArmed: boolean },
) {
  try {
    await proveAdminLogin(context, wayIn, wayIn.access);
  } catch (error) {
    const isFull = isDiskFull(error);
    if (!isUndoArmed || !(isFull || error instanceof StepFailure)) throw error;
    throw new StepFailure(
      `${isFull ? jobDiskFullProblem : `${describeError(error)}.`} Fleet has confirmed nothing, so the machine turns ${username} on again within ${undoMinutes} minutes`,
    );
  }
  const { result, problems } = await runAbout(context, wayIn, username, keepOff).catch((error: unknown) =>
    explainLostAnswer(
      error,
      `${username} stays turned off, or the machine turns it on again within ${undoMinutes} minutes. Run this job again`,
    ),
  );
  if (result === 'on') throw new StepFailure(`The machine has turned ${username} on again. Run this job again`);
  if (result !== 'off') {
    throw new StepFailure(`Fleet could not see whether ${username} stays turned off. Run this job again. ${problems}`);
  }
  context.log(
    `${username} stays turned off: SSH, sudo and the shell refuse it. SFTP and port forwarding through Tailscale SSH still follow your Tailscale policy`,
  );
}

/** Comes last, because the undo cannot bring programs back. */
async function stopWhatStillRuns(context: JobContext, wayIn: WayIn, username: string) {
  const { result, output, problems } = await runAbout(context, wayIn, username, stopPrograms).catch((error: unknown) =>
    explainLostAnswer(error, `${username} is turned off, but some of its programs may still run. Run this job again`),
  );
  if (result !== 'stopped') {
    throw new StepFailure(
      `${username} is turned off, but some of its programs may still run. Run this job again, or restart the machine. ${problems}`,
    );
  }
  context.log(`Nothing that ${username} started runs any more, and its scheduled commands do not start`);
  const services = /^services=(.*)$/m.exec(output)?.[1]?.trim();
  if (services) {
    context.log(
      `These services of the machine still run programs as ${username}, because Fleet leaves them alone: ${services}`,
    );
  }
  const lingerCommand = output.includes('lingering=yes') ? ` && ${turnLingeringOnCommand(username)}` : '';
  context.log(`To turn ${username} on again: ${turnOnCommand(username)}${lingerCommand}`);
}
