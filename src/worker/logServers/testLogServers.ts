import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { findTestProblem } from '../../server/logServers/findLogProblem';
import { readLogServers } from '../../server/logServers/logServers';
import { StepFailure, succeededWith, type JobContext, type Step } from '../jobContext';
import { openWayIn, runAsRoot, type WayIn } from '../setUpMachine/login';
import { takesLogs } from './logGateway';
import { readLines, readLogTokens } from './sendLogs';

const testUnit = 'fleet-log-test';
const storeUnit = 'fleet-log-store.service';
const gatewayUnit = 'fleet-log-gateway.service';
const outageSeconds = 180;
const linesBefore = 20;
const linesDuring = 40;
const lookPauseMilliseconds = 5000;
const stopLooks = 12;
const otherLooks = 20;
const returnLooks = (outageSeconds * 1000) / lookPauseMilliseconds + 36;
/** vlagent waits up to a minute between two tries. */
const catchUpLooks = 60;
const cleanUpMilliseconds = 60_000;

/**
 * The machine itself starts the log server again: after the time, when the unit is stopped, and after a restart of the machine, because both
 * units are turned on. So a worker that stops in the middle leaves nothing behind.
 */
const stopScript = `
systemctl is-active --quiet vlagent.service || { echo "This machine does not send its own logs yet" >&2; exit 1; }
systemctl is-active --quiet ${testUnit}.service && { echo "Another test runs on this machine" >&2; exit 1; }
exec systemd-run --quiet --collect --unit=${testUnit} \\
  --property="ExecStopPost=systemctl --no-block start ${storeUnit} ${gatewayUnit}" \\
  sh -c "systemctl stop ${gatewayUnit} ${storeUnit} && exec sleep ${outageSeconds}"
`;
const startScript = `systemctl stop ${testUnit}.service 2> /dev/null; systemctl --no-block start ${storeUnit} ${gatewayUnit}\n`;

const writeScript = (mark: string, from: number, until: number) =>
  `for number in $(seq ${from} ${until}); do echo "${mark} line $number"; sleep 0.5; done | systemd-cat --identifier=fleet-log-test\n`;

async function runOrFail(context: JobContext, wayIn: WayIn, script: string) {
  const { code, problems } = await runAsRoot(context, wayIn, { script });
  if (code !== 0) throw new StepFailure(problems || 'The machine did not do what the test needs');
}

/** Asks again until it is so. False when that takes longer than the looks. */
async function waitUntil({ signal }: JobContext, looks: number, isSo: () => Promise<boolean>) {
  for (let look = 0; look < looks; look += 1) {
    if (await isSo()) return true;
    await wait(lookPauseMilliseconds, undefined, { signal });
  }
  return false;
}

/** Stops one log server for three minutes, and shows that no line is lost. */
export const testLogServers: Step = async (context) => {
  const { database, settings, job, log, signal } = context;
  const problem = findTestProblem(database, job.machineId ?? '', settings, { isStarted: true });
  if (problem) throw new StepFailure(problem);
  const servers = readLogServers(database) ?? [];
  const tested = servers.find(({ machineId }) => machineId === job.machineId);
  const other = servers.find(({ machineId }) => machineId !== job.machineId);
  if (!tested || !other) throw new StepFailure('Two log servers are needed for this test');
  const { readToken, writeToken } = readLogTokens(context);
  const answers = (server: typeof tested) => takesLogs(server, writeToken, signal);
  if (!(await answers(other)))
    throw new StepFailure('The other log server does not respond, so this one must not stop');
  if (!(await answers(tested))) throw new StepFailure('This log server already did not respond before the test');

  const wayIn = openWayIn(context);
  const mark = `Fleet tests its log servers (${randomUUID()})`;
  const count = linesBefore + linesDuring;
  const hasAll = async (server: typeof tested) =>
    new Set(await readLines(context, server, { readToken, text: mark, mostRows: count * 2 })).size === count;

  await runOrFail(context, wayIn, writeScript(mark, 1, linesBefore));
  try {
    await runOrFail(context, wayIn, stopScript);
    if (!(await waitUntil(context, stopLooks, async () => !(await answers(tested))))) {
      throw new StepFailure('The log server did not stop, so nothing was tested');
    }
    log(`Stopped the log server for ${outageSeconds / 60} minutes`);
    await runOrFail(context, wayIn, writeScript(mark, linesBefore + 1, count));
    if (!(await waitUntil(context, otherLooks, () => hasAll(other)))) {
      throw new StepFailure('The other log server did not receive all lines while this one was down');
    }
    log(`The other log server received all ${count} lines meanwhile`);
    if (!(await waitUntil(context, returnLooks, () => answers(tested)))) {
      throw new StepFailure(
        `The log server did not start again. On the machine, run: journalctl -u ${storeUnit} -u ${gatewayUnit}`,
      );
    }
    log('The log server runs again');
  } catch (error) {
    // The job may be cancelled, and this has to get there nevertheless.
    const cleanUp = { ...context, signal: AbortSignal.timeout(cleanUpMilliseconds) };
    await runAsRoot(cleanUp, wayIn, { script: startScript }).catch(() =>
      log(`The machine starts the log server again automatically within ${outageSeconds / 60} minutes`),
    );
    throw error;
  }
  if (!(await waitUntil(context, catchUpLooks, () => hasAll(tested)))) {
    throw new StepFailure('The log server did not receive all lines that were written while it was down');
  }
  return succeededWith(`No line was lost: both log servers have all ${count} lines`);
};
