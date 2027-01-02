import { setTimeout as wait } from 'node:timers/promises';
import { recordEvent } from '../../server/events/events';
import { jobParametersSchema } from '../../server/jobs/jobParameters';
import type { WorkerSettings } from '../../server/settings';
import { findUpdatesProblem } from '../../server/updatesOfMachines/findUpdatesProblem';
import { isLeftOut, type UpdateScope } from '../../shared';
import { StepFailure, succeededWith, type JobContext, type Step } from '../jobContext';
import { saveFinding } from '../saveFinding';
import { openWayIn, runAsRoot, type WayIn } from '../setUpMachine/login';
import { describeOpening, readOpening } from './askAboutSsh';
import { askMachine } from './askMachine';
import { listNames } from './listNames';
import { listRunning, proveServicesRun } from './runningServices';

const lookMilliseconds = 3000;
const longestSilenceMilliseconds = 5 * 60_000;
const longestInstallMilliseconds = 90 * 60_000;
const lockSeconds = 600;
const neededMegabytes = 500;
const neededBootMegabytes = 150;
const linesAtOnce = 500;
const mostNamesInOutput = 1000;

/** From the role `firewall`: dpkg finds its `ufw` before the real one, which could load the files of UFW for a package. */
const packageGuard = '/usr/local/lib/fleet/package-guard';

const unit = 'fleet-updates';
/** In memory, so that a full disk stops neither the output nor the result. */
const folder = '/run/fleet-updates';

/** `security` is what the timer of the machine installs, by the same rules, also while that is off. */
const installCommands: Record<UpdateScope, string> = {
  security: `
until=$(($(date +%s) + ${lockSeconds}))
while true; do
  code=0
  unattended-upgrade --verbose > "$folder/attempt" 2>&1 || code=$?
  cat "$folder/attempt"
  # Another program took the lock after the wait.
  if [ "$code" = 0 ] || ! grep -q 'Lock could not be acquired' "$folder/attempt" || [ "$(date +%s)" -ge "$until" ]; then break; fi
  sleep 5
done`,
  // Without a removal of anything. Never another release of the system, because that needs other sources.
  all: `
code=0
apt-get --yes --with-new-pkgs $options upgrade || code=$?`,
};

/** Runs on the machine by itself, because a connection that breaks must not stop dpkg in the middle. */
const describeInstall = (settings: WorkerSettings, scope: UpdateScope) => `
# A shutdown waits for this script, and a program that it runs is finished first.
trap : TERM
export DEBIAN_FRONTEND=noninteractive LC_ALL=C.UTF-8
folder=${folder}
options='-o DPkg::Lock::Timeout=${lockSeconds} -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold'
finish() { echo "$1" > "$folder/result.new"; mv "$folder/result.new" "$folder/result"; exit 0; }
list_packages() { dpkg-query --show --showformat '\${Package}:\${Architecture} \${Version}\\n' | sort; }

# apt waits for only one of its locks by itself.
python3 - << 'END' || finish 'locked'
import fcntl, sys, time
until = time.monotonic() + ${lockSeconds}
said = False
for path in ("/var/lib/dpkg/lock-frontend", "/var/lib/apt/lists/lock", "/var/cache/apt/archives/lock"):
    with open(path, "a") as lock:
        while True:
            try:
                fcntl.lockf(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError:
                if time.monotonic() > until:
                    sys.exit(1)
                if not said:
                    print("Another program installs packages. Waiting for it, for up to ${lockSeconds / 60} minutes", flush=True)
                    said = True
                time.sleep(3)
END

free_megabytes() { df --output=avail --block-size=1M "$1" | tail -n 1 | tr -d ' '; }
for place in / /var; do
  if [ "$(free_megabytes $place)" -lt ${neededMegabytes} ]; then finish "full $place $(free_megabytes $place)"; fi
done
if mountpoint --quiet /boot && [ "$(free_megabytes /boot)" -lt ${neededBootMegabytes} ]; then finish "full /boot $(free_megabytes /boot)"; fi

${readOpening(settings, 'load')}
if [ -n "$opening" ]; then
  guarded=$(apt-config dump --format '%v' DPkg::Path 2> /dev/null)
  if [ ! -x ${packageGuard}/ufw ] || [ "\${guarded%%:*}" != ${packageGuard} ]; then finish "opening $opening"; fi
  echo "opening $opening" >> "$folder/facts"
fi

if ! apt-get -o APT::Update::Error-Mode=any update; then echo lists >> "$folder/facts"; fi
# After an installation that was cut off.
if [ -n "$(ls /var/lib/dpkg/updates)" ] || [ -n "$(dpkg --audit)" ]; then PATH="${packageGuard}:$PATH" dpkg --configure --pending --force-confdef --force-confold; fi
list_packages > "$folder/before"
${installCommands[scope]}
list_packages > "$folder/after"
comm -13 "$folder/before" "$folder/after" | sed 's/^/changed /' >> "$folder/facts"
apt-get --simulate --with-new-pkgs upgrade | sed -nE 's/^Inst ([^ ]+) \\[.*(-security|Debian-Security).*/security \\1/p; s/^Inst ([^ ]+) \\[.*/waiting \\1/p' >> "$folder/facts"
apt-mark showhold | sed 's/^/held /' >> "$folder/facts"
if [ -e /run/reboot-required ]; then echo restart >> "$folder/facts"; fi
finish "ended $code"
`;

const startScript = (settings: WorkerSettings, scope: UpdateScope) => `
set -eu
case "$(systemctl show --property ActiveState --value ${unit}.service)" in inactive | failed) ;; *) echo state=busy; exit 0 ;; esac
if [ -e ${folder} ]; then echo state=unread; exit 0; fi
mkdir -m 700 ${folder}
cat > ${folder}/install.sh << 'END_OF_INSTALL'
${describeInstall(settings, scope)}
END_OF_INSTALL
systemctl reset-failed ${unit}.service 2> /dev/null || true
# As the system's own service for updates, so that a shutdown waits for dpkg.
systemd-run --quiet --unit=${unit} --property=KillMode=process --property=TimeoutStopSec=900 \\
  --property=StandardOutput=append:${folder}/log --property=StandardError=append:${folder}/log /bin/bash ${folder}/install.sh
echo state=started
`;

/** The state first, because a result that comes in between must not be missed. */
const lookScript = (linesRead: number) => `
echo "state=$(systemctl show --property ActiveState --value ${unit}.service)"
echo "result=$(cat ${folder}/result 2> /dev/null)"
if [ -e ${folder}/result ]; then sed 's/^/fact=/' ${folder}/facts 2> /dev/null; fi
complete=$(cat ${folder}/log 2> /dev/null | wc -l)
count=$((complete - ${linesRead}))
if [ "$count" -gt ${linesAtOnce} ]; then count=${linesAtOnce}; fi
echo "count=$count"
echo output=
# Of a line that was written over, such as for the progress of dpkg, only the last state.
tail -n +${linesRead + 1} ${folder}/log 2> /dev/null | head -n "$count" | sed 's/\\r*$//; s/.*\\r//'
exit 0
`;

interface Look {
  isRunning: boolean;
  result: string;
  facts: string[];
  /** How many lines of the log these are. The machine counts, because what divides lines here can be a part of one there. */
  count: number;
  lines: string[];
}

function readLook(output: string): Look | null {
  const all = output.split('\n');
  const outputAt = all.indexOf('output=');
  if (outputAt < 0) return null;
  const header = all.slice(0, outputAt);
  const valuesOf = (key: string) =>
    header.filter((line) => line.startsWith(`${key}=`)).map((line) => line.slice(key.length + 1));
  const lines = all.slice(outputAt + 1);
  return {
    isRunning: !['inactive', 'failed'].includes(valuesOf('state')[0] ?? ''),
    result: valuesOf('result')[0] ?? '',
    facts: valuesOf('fact'),
    count: Number(valuesOf('count')[0]) || 0,
    // An empty output has one empty line.
    lines: lines.length === 1 && lines[0] === '' ? [] : lines,
  };
}

/** Shows the output until the installation has ended. The machine can be away meanwhile, such as while Tailscale is updated. */
async function follow(context: JobContext, wayIn: WayIn): Promise<Look> {
  const { log, signal } = context;
  const until = Date.now() + longestInstallMilliseconds;
  let lastAnswer = Date.now();
  let linesRead = 0;
  for (;;) {
    const output = await askMachine(context, wayIn, lookScript(linesRead));
    const look = output === null ? null : readLook(output);
    if (look) {
      lastAnswer = Date.now();
      look.lines.forEach(log);
      linesRead += look.count;
      // All of the output first.
      if (look.count === linesAtOnce) continue;
      if (!look.isRunning) return look;
    } else if (Date.now() - lastAnswer > longestSilenceMilliseconds) {
      throw new StepFailure(
        'The machine has not responded for 5 minutes. The installation continues there on its own. Run this job again to see how it ended',
        'no_answer',
      );
    }
    if (Date.now() > until) {
      throw new StepFailure(
        'The installation has not finished after 90 minutes. It is still running on the machine. Check it there',
      );
    }
    await wait(lookMilliseconds, undefined, { signal });
  }
}

/** Reads what an earlier job left there first, such as one that lost the connection. */
async function start(context: JobContext, wayIn: WayIn, scope: UpdateScope) {
  for (;;) {
    const { output, problems } = await runAsRoot(context, wayIn, { script: startScript(context.settings, scope) });
    if (output.includes('state=started')) return;
    const isBusy = output.includes('state=busy');
    if (!isBusy && !output.includes('state=unread')) {
      throw new StepFailure(`The installation could not be started. ${problems}`);
    }
    context.log(
      isBusy
        ? 'An earlier installation started by Fleet is still running. Waiting for it to finish'
        : 'This is the result of the last installation, which had not been read yet',
    );
    const look = await follow(context, wayIn);
    await saveInstalled(context, wayIn, look);
    context.log(`${explainResult(look) ?? 'It ended without a problem'}. Starting a new one`);
  }
}

/** The folder goes last, so that a result is never lost. */
async function saveInstalled(context: JobContext, wayIn: WayIn, { facts }: Look): Promise<number> {
  const changed = factsOf(facts, 'changed');
  if (changed.length > 0) {
    context.log('Installed:');
    changed.slice(0, mostNamesInOutput).forEach((name) => context.log(name));
    await saveFinding(context, (transaction) =>
      recordEvent(transaction, {
        machineId: context.job.machineId,
        type: 'updates_installed',
        message: `${countPackages(changed.length)} updated`,
        actor: 'fleet',
      }),
    );
  }
  await runAsRoot(context, wayIn, { script: `rm -rf ${folder}\n` });
  return changed.length;
}

const factsOf = (facts: string[], key: string) =>
  facts.filter((fact) => fact.startsWith(`${key} `)).map((fact) => fact.slice(key.length + 1));

function explainResult({ result }: Look) {
  const [kind, ...details] = result.split(' ');
  if (kind === 'locked') {
    return `Another program installed packages for longer than ${lockSeconds / 60} minutes. Nothing was changed. Try again later`;
  }
  if (kind === 'full') {
    return `The disk of the machine is almost full: ${details[1]} MB are free in ${details[0]}. Nothing was changed. Free up space first`;
  }
  if (kind === 'opening') {
    return `A package can make UFW load its files, and ${describeOpening(details.join(' '))}. Nothing was changed, because this machine does not have the part of Fleet that prevents such a load. The next setup run or firewall change on it installs that part`;
  }
  if (kind !== 'ended') {
    return 'The installation was interrupted, for example by a restart of the machine. Run this job again: it first repairs what was left unfinished';
  }
  return details[0] === '0' ? null : 'Not all updates could be installed. The output has the reason';
}

const install: Step = async (context) => {
  const { database, job, log, settings, signal } = context;
  const machineId = job.machineId ?? '';
  const { updateScope: scope = 'security' } = jobParametersSchema.parse(job.parameters);
  const problem = findUpdatesProblem(database, machineId, settings);
  if (problem) throw new StepFailure(problem);
  const wayIn = openWayIn(context);
  const before = await listRunning(context, wayIn);
  const look = await startAndFollow();
  const changedCount = await saveInstalled(context, wayIn, look);
  const failure = explainResult(look);
  if (failure && changedCount === 0) throw new StepFailure(failure);
  const note = failure ?? describeEnd(look, changedCount, scope);
  // Half an update breaks a service more easily than a whole one.
  await proveServicesRun(context, wayIn, before, note);
  if (failure) throw new StepFailure(failure);
  return succeededWith(note);

  async function startAndFollow() {
    try {
      await start(context, wayIn, scope);
      return await follow(context, wayIn);
    } catch (error) {
      if (signal.aborted) log('What was started on the machine continues there, because dpkg must not be interrupted');
      throw error;
    }
  }
};

const countPackages = (count: number) => (count === 1 ? '1 package' : `${count} packages`);

function describeEnd({ facts }: Look, changedCount: number, scope: UpdateScope): string {
  const security = factsOf(facts, 'security');
  const waiting = [...security, ...factsOf(facts, 'waiting')];
  const leftOut = scope === 'security' ? waiting.filter(isLeftOut) : [];
  // apt names only the source of the newest version, so the page can know of more that are for security.
  const missed = (scope === 'all' ? waiting : security).filter((name) => !leftOut.includes(name));
  const held = factsOf(facts, 'held');
  const [opening] = factsOf(facts, 'opening');
  return [
    changedCount === 0 ? 'There was nothing to install' : `${countPackages(changedCount)} updated`,
    facts.includes('lists') && 'Not all package lists could be refreshed, so more updates can be waiting',
    missed.length > 0 && `Still waiting. The output may show why: ${listNames(missed)}`,
    leftOut.length > 0 &&
      `Skipped, because they are more disruptive: ${listNames(leftOut)}. "Install all updates" includes them`,
    held.length > 0 && `Held back on the machine: ${listNames(held)}`,
    opening !== undefined && `UFW did not load its files with them, because ${describeOpening(opening)}`,
    facts.includes('restart') && 'The machine needs a restart, and Fleet has not restarted it',
  ]
    .filter(Boolean)
    .join('. ');
}

export const installUpdates = { steps: { install_updates: install } };
