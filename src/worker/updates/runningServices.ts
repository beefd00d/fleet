import { StepFailure, type JobContext } from '../jobContext';
import type { WayIn } from '../setUpMachine/login';
import { askMachine, askUntil } from './askMachine';
import { listNames } from './listNames';

const pauseMilliseconds = 5000;
/** The services of Swarm need some time after a start of Docker. */
const longestReturnMilliseconds = 3 * 60_000;

const dockerIsSilent = 'containers=unknown';

/**
 * The services that start with the machine and run, and the containers that run. A task of Swarm gets a new name each time that it starts, so
 * only the name of its service counts. Docker is asked at its socket, because `docker ps` refuses to talk to a daemon that is older than
 * itself, and the package of Ubuntu leaves the old daemon running until the restart.
 */
const listScript = `
set -eu
for unit in $(systemctl list-units --type=service --state=running --plain --no-legend | cut -d ' ' -f 1); do
  case "$(systemctl is-enabled "$unit" 2> /dev/null || true)" in enabled | enabled-runtime | alias) echo "service $unit" ;; esac
done
if systemctl is-active --quiet docker; then
  python3 - << 'END' || echo '${dockerIsSilent}'
import http.client, json, re, socket
connection = http.client.HTTPConnection("localhost")
connection.sock = socket.socket(socket.AF_UNIX)
connection.sock.settimeout(20)
connection.sock.connect("/run/docker.sock")
connection.request("GET", "/containers/json")
answer = connection.getresponse()
if answer.status != 200:
    raise SystemExit(1)
for container in json.load(answer):
    print("container", re.sub(r"(\\.[^.]+)\\.[a-z0-9]{25}$", r"\\1", container["Names"][0].lstrip("/")))
END
fi
echo done
`;

const linePattern = /^(service|container) [^\s]+$/;

const readList = (output: string | null): Set<string> | null =>
  output?.trimEnd().endsWith('done') ? new Set(output.split('\n').filter((line) => linePattern.test(line))) : null;

/** What runs before a change, to compare with afterwards. */
export async function listRunning(context: JobContext, wayIn: WayIn): Promise<Set<string>> {
  const output = await askMachine(context, wayIn, listScript);
  const running = readList(output);
  if (!running) throw new StepFailure('Fleet could not see which services run on the machine, so it changed nothing');
  if (output?.includes(dockerIsSilent)) context.log('Docker does not respond, so the containers are not compared');
  return running;
}

/** What ran before and does not come back by itself, or null when the machine does not say. */
export async function findStopped(context: JobContext, wayIn: WayIn, before: Set<string>): Promise<string[] | null> {
  let stopped: string[] | null = null;
  await askUntil(
    context,
    async () => {
      const running = readList(await askMachine(context, wayIn, listScript));
      if (running) stopped = [...before].filter((name) => !running.has(name));
      return stopped?.length === 0 || null;
    },
    { pauseMilliseconds, until: Date.now() + longestReturnMilliseconds },
  );
  return stopped;
}

/** Fails when something is still away, so that nobody takes a broken machine for a good one. */
export async function proveServicesRun(context: JobContext, wayIn: WayIn, before: Set<string>, done: string) {
  context.log('Comparing the running services and containers with those from before');
  const stopped = await findStopped(context, wayIn, before);
  if (!stopped) throw new StepFailure(`${done}. The machine does not report what is running now. Check it`);
  if (stopped.length > 0) {
    throw new StepFailure(`${done}. These were running before and are not running now: ${listNames(stopped)}`);
  }
  context.log('Everything that was running before is running again');
}
