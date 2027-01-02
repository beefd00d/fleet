import { Card, Empty } from 'antd';
import { taskDefinitions, type RunningAtOnce, type RunningGroup, type TimeAxis } from '../../../shared';
import { makeScale } from '../../common/chartScale';
import { LinkedText } from '../../common/LinkedText';
import { NoteWithMore } from '../../common/MoreInformation';
import { drawingHeight, drawingWidth, placeTime, TimeChart } from '../../common/TimeChart';
import { formatDuration } from '../diagnosticsText';
import { countOf } from './chartParts';

const groups = [
  {
    key: 'machines',
    title: 'Scheduled tasks on machines',
    nothingRan: 'No scheduled task ran on a machine',
    waiting: 'Waiting for a free slot',
    nobodyWaited: 'No task waited for a free slot',
    describeWaiting: (count: number) => `Up to ${countOf(count, 'task')} waited for a free slot`,
  },
  {
    key: 'jobs',
    title: 'Jobs',
    nothingRan: 'No job ran',
    waiting: 'Waiting in the queue, for any reason',
    nobodyWaited: 'No job waited in the queue',
    describeWaiting: (count: number) => `Up to ${countOf(count, 'job')} waited in the queue`,
  },
] as const;

/** Whether the two limits hold work up. */
export function RunningAtOnceCharts({ running }: { running: RunningAtOnce }) {
  const { recordedSince, limitsChanged, partMilliseconds } = running;
  const hasRecords = running.parts.some((_, index) => running.machines.running[index] !== null);
  return (
    <Card>
      <div className="text-base font-semibold">Running at once</div>
      {hasRecords ? (
        <>
          <div className="mb-4">
            <LinkedText
              text={`The solid line shows the highest number at once within each ${formatDuration(partMilliseconds)}, and the dark area the average. The dashed line is the limit from Settings > General. A high line above a low dark area means short peaks. If work often waits and the limit is reached for long periods, a higher limit helps.`}
            />
          </div>
          <div className="grid gap-x-10 gap-y-8 lg:grid-cols-2">
            {groups.map((group) => (
              <GroupChart key={group.key} group={group} numbers={running[group.key]} running={running} />
            ))}
          </div>
          <div className="mt-6">
            <NoteWithMore
              title="What these graphs leave out"
              more={[
                `Tasks of Fleet itself, such as ${taskDefinitions.pulse_read.title}, do not count toward a limit.`,
                'Fleet does not record when jobs that pause, such as benchmarks and pointing a name, used a slot.',
                'Tasks that are waiting now appear only after they have started.',
                'Fleet records how long a task waited for a slot, but not when.',
                'An interrupted run counts only at its start.',
              ]}
            >
              {recordedSince && `There are no records from before ${recordedSince}. `}
              {limitsChanged && `The limits were last changed on ${limitsChanged}. The lines show the current ones. `}
              Tasks of Fleet itself and jobs that pause are not shown. A wait is drawn directly before the start, but
              may have been earlier.
            </NoteWithMore>
          </div>
        </>
      ) : (
        <Empty description="No runs in this period" />
      )}
    </Card>
  );
}

interface GroupChartProps {
  group: (typeof groups)[number];
  numbers: RunningGroup;
  running: RunningAtOnce;
}

function GroupChart({ group, numbers, running }: GroupChartProps) {
  const { axis, parts, partMilliseconds, limitsChanged } = running;
  const pausedJobs = group.key === 'jobs' ? running.pausedJobs : 0;
  const { limit, highestRunning, highestWaiting, timeAtLimit, shareAtLimit, waitingKnownSince } = numbers;
  const describeWaiting = () => {
    if (!isWaitingKnown) return 'Waiting was not recorded in this period';
    return highestWaiting > 0 ? group.describeWaiting(highestWaiting) : group.nobodyWaited;
  };
  const isWaitingKnown = numbers.waiting.some((count) => count !== null);
  const reached =
    timeAtLimit > 0
      ? `was reached for ${formatDuration(timeAtLimit)} in total, ${describeShare(shareAtLimit)} of the time`
      : 'was never reached';
  const summary = [
    ...(highestRunning === 0 && highestWaiting === 0
      ? [group.nothingRan]
      : [
          `At most ${highestRunning} at once, with a limit of ${limit}`,
          limitsChanged ? `Since the change on ${limitsChanged}, it ${reached}` : `The limit ${reached}`,
          describeWaiting(),
        ]),
    ...(pausedJobs > 0 ? [`Not counted: ${countOf(pausedJobs, 'job')} with pauses`] : []),
  ].join('. ');
  const endOfPart = (index: number) => parts[index + 1]?.at ?? axis.until;
  const runningScale = makeScale(Math.max(limit, highestRunning), { isWhole: true });
  const waitingScale = makeScale(Math.max(1, highestWaiting), { isWhole: true });
  const limitPlace = limit / runningScale.top;
  const draw = (values: (number | null)[], top: number) => stepsOf(values, { axis, top, endOfPart, parts });
  return (
    <TimeChart
      title={group.title}
      summary={summary}
      axis={axis}
      moments={parts.map(({ at }, index) => (at + endOfPart(index)) / 2)}
      describe={(index) => {
        const [ran, waited] = [numbers.running[index] ?? null, numbers.waiting[index] ?? null];
        return {
          title: `${formatDuration(partMilliseconds)} from ${parts[index]?.text}`,
          lines: [
            ran === null
              ? 'No records'
              : `${describeMost(ran, 'running')}, ${describeMean(numbers.meanRunning[index])} on average`,
            ...(ran === null
              ? []
              : [
                  waited === null
                    ? 'Waiting not recorded'
                    : `${describeMost(waited, 'waiting')}, ${describeMean(numbers.meanWaiting[index])} on average`,
                ]),
            `Limit: ${limit}`,
          ],
        };
      }}
      panels={[
        {
          title: 'Running (number at once)',
          scale: runningScale,
          drawing: (
            <Steps
              highest={draw(numbers.running, runningScale.top)}
              mean={draw(numbers.meanRunning, runningScale.top)}
              color="var(--ant-color-primary)"
            />
          ),
          marks: (
            <div
              className="absolute inset-x-0 border-t-2 border-dashed border-text"
              style={{ bottom: `${limitPlace * 100}%` }}
            >
              <span className="absolute right-0 bottom-0.5 bg-container px-1 text-xs">Limit {limit}</span>
            </div>
          ),
        },
        {
          title: `${group.waiting} (number at once)`,
          scale: waitingScale,
          drawing: (
            <Steps
              highest={draw(numbers.waiting, waitingScale.top)}
              mean={draw(numbers.meanWaiting, waitingScale.top)}
              color="var(--ant-color-text-secondary)"
            />
          ),
          isLow: true,
        },
      ]}
    >
      {waitingKnownSince && <div className="text-text-secondary">Waiting is recorded since {waitingKnownSince}</div>}
    </TimeChart>
  );
}

const describeMost = (count: number, what: string) => (count === 0 ? `None ${what}` : `At most ${count} ${what}`);

const means = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 2 });
const describeMean = (mean: number | null | undefined) => means.format(mean ?? 0);

const describeShare = (share: number) => (share < 0.01 ? 'less than 1%' : `${Math.round(share * 100)}%`);

interface StepsOptions {
  axis: TimeAxis;
  top: number;
  parts: RunningAtOnce['parts'];
  endOfPart: (index: number) => number;
}

/** A level line for each part. It ends where nothing is known. */
function stepsOf(values: (number | null)[], { axis, top, parts, endOfPart }: StepsOptions) {
  const placeX = (at: number) => (placeTime(axis, at) * drawingWidth).toFixed(1);
  const first = values.findIndex((value) => value !== null);
  if (first === -1) return { tops: '', area: '' };
  const steps = values.slice(first).map((value, offset) => {
    const index = first + offset;
    const y = ((1 - (value ?? 0) / top) * drawingHeight).toFixed(1);
    return `${placeX(parts[index]?.at ?? axis.since)},${y} L${placeX(endOfPart(index))},${y}`;
  });
  const begin = placeX(parts[first]?.at ?? axis.since);
  return {
    tops: steps.map((step) => `M${step}`).join(' '),
    area: `M${steps.join(' L')} L${drawingWidth},${drawingHeight} L${begin},${drawingHeight} Z`,
  };
}

interface StepsProps {
  highest: ReturnType<typeof stepsOf>;
  mean: ReturnType<typeof stepsOf>;
  color: string;
}

function Steps({ highest, mean, color }: StepsProps) {
  return (
    <>
      {/* Only a tint. Its edge has the same width in every size, so that a part with a single run is seen on a phone too. */}
      <path
        d={highest.area}
        fill={color}
        fillOpacity="0.1"
        stroke={color}
        strokeOpacity="0.12"
        strokeWidth="1"
        vectorEffect="non-scaling-stroke"
      />
      <path d={mean.area} fill={color} />
      {/* Without lines up and down between two parts: with work in every hour they filled the whole graph. */}
      <path d={highest.tops} fill="none" stroke={color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
    </>
  );
}
