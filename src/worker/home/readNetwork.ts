import type { Gateway } from '../../server/home/homeGateway';
import { forgetOthers, networkKey, readNetworkSnapshot, saveHomeSnapshot } from '../../server/home/homeSnapshots';
import { listWatchedDevices, type WatchedDevice } from '../../server/home/watchedDevices';
import type { WorkerSettings } from '../../server/settings';
import { defaultSshPort, httpPort, httpsPort, type NetworkSnapshot } from '../../shared';
import { shellQuote } from '../shellQuote';
import { hasAnswered, probePort } from '../ssh';
import type { FleetTask } from '../tasks/task';
import { withGateway } from './gatewaySession';

const gatewayMilliseconds = 60_000;
const longestResponseMilliseconds = 60_000;

/**
 * Asks each address that comes in, one on a line, and prints `<line> <time of the ping or -> <answer on 443> <answer on 80>`. `bash` is
 * on every system that Fleet sets up.
 */
const askScript = `
export LC_ALL=C
ask_port() {
  answer=$(timeout 3 bash -c ': < "/dev/tcp/$0/$1"' "$1" "$2" 2>&1) && { echo open; return; }
  case "$answer" in *refused*) echo refused ;; *) echo silent ;; esac
}
number=0
while IFS= read -r address; do
  number=$((number + 1))
  (
    time=$(ping -n -c 3 -W 2 "$address" 2> /dev/null | sed -n 's#^r.* = [0-9.]*/\\([0-9.]*\\)/.*#\\1#p')
    echo "$number \${time:--} $(ask_port "$address" ${httpsPort}) $(ask_port "$address" ${httpPort})"
  ) < /dev/null &
done
wait
`;

interface Answer {
  isUp: boolean;
  responseMs: number | null;
  pagePort: NetworkSnapshot['pagePort'];
}

const answerLine = /^(\d{1,4}) (-|\d{1,6}(?:\.\d{1,6})?) (open|refused|silent) (open|refused|silent)$/;

/** By the number of the line. The gateway decides what is in it, so only lines of the expected form count. */
export function parseAnswers(output: string): Map<number, Answer> {
  return new Map(
    output.split('\n').flatMap((line): [number, Answer][] => {
      const [, number, time, https, http] = answerLine.exec(line.trim()) ?? [];
      if (!number) return [];
      const responseMs = time === '-' ? null : Math.min(Number(time), longestResponseMilliseconds);
      return [
        [
          Number(number),
          {
            isUp: responseMs !== null || https !== 'silent' || http !== 'silent',
            responseMs,
            pagePort: https === 'open' ? httpsPort : http === 'open' ? httpPort : null,
          },
        ],
      ];
    }),
  );
}

type Outcome = Answer | { problem: string };

async function askThroughGateway(
  gateway: Gateway,
  devices: WatchedDevice[],
  running: { settings: WorkerSettings; signal: AbortSignal },
): Promise<Outcome[]> {
  const answer = await withGateway(gateway, running, (ask) =>
    ask({
      command: `bash -c ${shellQuote(askScript)}`,
      input: devices.map(({ address }) => `${address}\n`).join(''),
      timeoutMilliseconds: gatewayMilliseconds,
    }),
  );
  if ('problem' in answer) return devices.map(() => answer);
  const answers = parseAnswers(answer.output);
  return devices.map((_, index) => answers.get(index + 1) ?? { problem: `${gateway.name} could not ask it` });
}

/** From the central machine. A container may not send a ping, so the time is the one of a connection. */
async function askDirectly({ address }: WatchedDevice, signal: AbortSignal): Promise<Answer> {
  const answers = await Promise.all(
    ([httpsPort, httpPort, defaultSshPort] as const).map(async (port) => {
      const startedAt = performance.now();
      const answer = await probePort(address, port, signal);
      return { port, answer, milliseconds: performance.now() - startedAt };
    }),
  );
  const answered = answers.filter(({ answer }) => hasAnswered(answer));
  const isPage = (port: number) => answers.some((one) => one.port === port && one.answer === 'open');
  return {
    isUp: answered.length > 0,
    responseMs: answered.length > 0 ? Math.min(...answered.map(({ milliseconds }) => milliseconds)) : null,
    pagePort: isPage(httpsPort) ? httpsPort : isPage(httpPort) ? httpPort : null,
  };
}

const neverAnswered = 'It has never answered. Check its address. Some devices are set to answer nobody';

type Place = Pick<NetworkSnapshot, 'address' | 'locationId'>;
const placeOf = ({ address, locationId }: WatchedDevice): Place => ({ address, locationId });
const isSamePlace = (one: Place, other: Place) => one.address === other.address && one.locationId === other.locationId;

/** Silence only means that a device is down when it has answered at this address before. */
export function describeAnswer(
  outcome: Outcome,
  { place, before, askedAt }: { place: Place; before: NetworkSnapshot | null; askedAt: Date },
): NetworkSnapshot {
  const lastUpAt = before && isSamePlace(before, place) ? before.lastUpAt : null;
  const nothing = { ...place, isUp: null, responseMs: null, pagePort: null, lastUpAt };
  if ('problem' in outcome) return { ...nothing, problem: outcome.problem };
  if (outcome.isUp) return { ...place, ...outcome, lastUpAt: askedAt.toISOString(), problem: null };
  return lastUpAt === null ? { ...nothing, problem: neverAnswered } : { ...nothing, isUp: false, problem: null };
}

/** Asks what nothing else watches whether it is on, from the gateway of its home or from here. One home never holds up another. */
export const readNetwork: FleetTask = async (database, settings, signal) => {
  const devices = listWatchedDevices(database);
  const behindGateways = new Map<string, { gateway: Gateway; devices: WatchedDevice[] }>();
  const asking: Promise<{ device: WatchedDevice; outcome: Outcome }[]>[] = [];
  for (const device of devices) {
    const { route } = device;
    if (route.kind === 'blocked') asking.push(Promise.resolve([{ device, outcome: { problem: route.problem } }]));
    else if (route.kind === 'direct') {
      asking.push(askDirectly(device, signal).then((outcome) => [{ device, outcome }]));
    } else {
      const { gateway } = route;
      const group = behindGateways.get(gateway.machineId) ?? { gateway, devices: [] };
      group.devices.push(device);
      behindGateways.set(gateway.machineId, group);
    }
  }
  for (const { gateway, devices: group } of behindGateways.values()) {
    asking.push(
      askThroughGateway(gateway, group, { settings, signal }).then((outcomes) =>
        group.map((device, index) => ({ device, outcome: outcomes[index] ?? { problem: neverAnswered } })),
      ),
    );
  }
  const answers = (await Promise.all(asking)).flat();
  const askedAt = new Date();
  database.transaction(
    (transaction) => {
      // The owner can have changed or removed one meanwhile.
      const current = new Map(listWatchedDevices(transaction).map((device) => [device.machineId, placeOf(device)]));
      for (const { device, outcome } of answers) {
        const { machineId } = device;
        const place = placeOf(device);
        const now = current.get(machineId);
        if (!now || !isSamePlace(now, place)) continue;
        const before = readNetworkSnapshot(transaction, machineId)?.data ?? null;
        const payload = describeAnswer(outcome, { place, before, askedAt });
        saveHomeSnapshot(transaction, machineId, { integration: networkKey, payload }, askedAt);
      }
      forgetOthers(transaction, [...current.keys()]);
    },
    { behavior: 'immediate' },
  );
  return undefined;
};
