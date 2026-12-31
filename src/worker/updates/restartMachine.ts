import { findRestartProblem, findUpdatesProblem } from '../../server/updatesOfMachines/findUpdatesProblem';
import { StepFailure, succeeded, type Step } from '../jobContext';
import { openWayIn, runAsRoot } from '../setUpMachine/login';
import { askMachine, askUntil } from './askMachine';
import { listRunning, proveServicesRun } from './runningServices';

const pauseMilliseconds = 5000;
const longestRestartMilliseconds = 15 * 60_000;

/** Asked with a short wait, so that the answer gets here before the connection ends. */
const restartScript = `
set -eu
for unit in fleet-updates apt-daily apt-daily-upgrade; do
  case "$(systemctl show --property ActiveState --value $unit.service)" in inactive | failed) ;; *) echo state=busy; exit 0 ;; esac
done
python3 - << 'END' || { echo state=busy; exit 0; }
import fcntl
with open("/var/lib/dpkg/lock-frontend", "a") as lock:
    fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
END
echo "boot=$(cat /proc/sys/kernel/random/boot_id)"
systemd-run --quiet --on-active=2 --timer-property=AccuracySec=100ms systemctl reboot
echo state=restarting
`;
const bootScript = 'echo "boot=$(cat /proc/sys/kernel/random/boot_id)"\n';
const readBoot = (output: string | null) => /^boot=([0-9a-f-]+)$/m.exec(output ?? '')?.[1] ?? null;

/** Only for a restart that the owner asked for. */
const restart: Step = async (context) => {
  const { database, job, log, settings } = context;
  const machineId = job.machineId ?? '';
  const problem = findUpdatesProblem(database, machineId, settings) ?? findRestartProblem(database, machineId);
  if (problem) throw new StepFailure(problem);
  const wayIn = openWayIn(context);
  const before = await listRunning(context, wayIn);
  const { output, problems } = await runAsRoot(context, wayIn, { script: restartScript });
  if (output.includes('state=busy')) {
    throw new StepFailure('Packages are being installed on the machine, so Fleet did not restart it. Try again later');
  }
  const oldBoot = readBoot(output);
  if (!output.includes('state=restarting') || !oldBoot) {
    throw new StepFailure(`The machine could not be restarted. ${problems}`);
  }
  log('The machine restarts. Waiting until it answers again');
  const newBoot = await askUntil(
    context,
    async () => {
      const boot = readBoot(await askMachine(context, wayIn, bootScript));
      return boot === oldBoot ? null : boot;
    },
    { pauseMilliseconds, until: Date.now() + longestRestartMilliseconds },
  );
  if (!newBoot) {
    throw new StepFailure(
      'The machine has not come back after 15 minutes. Look at it in the console of its provider',
      'no_answer',
    );
  }
  log('The machine has restarted and answers');
  await proveServicesRun(context, wayIn, before, 'The machine has restarted');
  return succeeded;
};

export const restartMachine = { steps: { restart_machine: restart } };
