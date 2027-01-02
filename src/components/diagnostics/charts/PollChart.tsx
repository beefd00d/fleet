import { useQuery } from '@tanstack/react-query';
import { Alert, Spin } from 'antd';
import { pollPointsQuery } from '../../../functions/diagnostics';
import type { PollPoints, PollPointsRequest } from '../../../shared';
import { makeDurationScale } from '../../common/chartScale';
import { drawingHeight, drawingWidth, placeTime, TimeChart } from '../../common/TimeChart';
import { describeFailure } from '../../connection/connection';
import { approximately, formatDuration } from '../diagnosticsText';
import { countOf, failedMark, LegendEntry, succeededMark } from './chartParts';

/** Since when a poll takes longer. Fleet keeps the sums of each hour and no single runs. */
export function PollChart({ request }: { request: PollPointsRequest }) {
  const { data, error } = useQuery(pollPointsQuery(request));
  if (error) return <Alert type="error" showIcon title={describeFailure(error)} />;
  if (!data) return <Spin className="min-h-72" />;
  const measured = data.parts.filter(
    ({ slowestSucceeded, slowestFailed }) => slowestSucceeded !== null || slowestFailed !== null,
  );
  if (measured.length === 0) return <div className="text-text-secondary">No finished runs to draw in this time</div>;
  return <PartsChart data={data} parts={measured} />;
}

const slowestOf = ({ slowestSucceeded, slowestFailed }: PollPoints['parts'][number]) =>
  Math.max(slowestSucceeded ?? 0, slowestFailed ?? 0);

const middleOf = ({ begin, end }: PollPoints['parts'][number]) => (begin + end) / 2;

function PartsChart({
  data: { axis, partMilliseconds, parts: all },
  parts,
}: {
  data: PollPoints;
  parts: PollPoints['parts'];
}) {
  const slowest = parts.reduce((best, part) => (slowestOf(part) > slowestOf(best) ? part : best));
  const failed = parts.reduce((total, part) => total + part.failed, 0);
  // As in the table, also those without a time.
  const runs = all.reduce((total, part) => total + part.runs, 0);
  const scale = makeDurationScale(slowestOf(slowest));
  const partText = formatDuration(partMilliseconds);
  // A short line for each part, so that nothing is drawn where nothing ran.
  const medians = parts.flatMap(({ begin, end, median }) => {
    if (median === null) return [];
    const [from, to] = [begin, end].map((moment) => (placeTime(axis, moment) * drawingWidth).toFixed(1));
    return [`M${from},${((1 - median / scale.top) * drawingHeight).toFixed(1)} H${to}`];
  });
  return (
    <TimeChart
      title="Duration over time"
      summary={`${countOf(runs, 'run')}, ${failed} failed. Slowest: ${formatDuration(slowestOf(slowest))} within ${partText} from ${slowest.text}`}
      axis={axis}
      moments={parts.map(middleOf)}
      describe={(index) => {
        const part = parts[index];
        if (!part) return { title: '', lines: [] };
        return {
          title: `${partText} from ${part.text}`,
          lines: [
            `${countOf(part.runs, 'run')}, ${part.failed} failed`,
            ...(part.median === null ? [] : [`Median ${approximately(formatDuration(part.median))}`]),
            ...(part.slowestSucceeded === null ? [] : [`Slowest ${formatDuration(part.slowestSucceeded)}`]),
            ...(part.slowestFailed === null ? [] : [`Slowest that failed ${formatDuration(part.slowestFailed)}`]),
          ],
        };
      }}
      panels={[
        {
          title: `Duration (${scale.unit})`,
          scale,
          drawing: (
            <path
              d={medians.join('')}
              stroke="var(--ant-color-text)"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          ),
          marks: parts.flatMap((part) =>
            (
              [
                [part.slowestSucceeded, succeededMark],
                [part.slowestFailed, `${failedMark} z-1`],
              ] as const
            ).map(
              ([duration, look]) =>
                duration !== null && (
                  <span
                    key={`${part.begin} ${look}`}
                    className={`absolute -translate-x-1/2 translate-y-1/2 ${look}`}
                    style={{
                      left: `${placeTime(axis, middleOf(part)) * 100}%`,
                      bottom: `${(duration / scale.top) * 100}%`,
                    }}
                  />
                ),
            ),
          ),
        },
      ]}
    >
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
        <LegendEntry sign={<span className="inline-block h-0.5 w-4 bg-text" />}>
          Median of those that succeeded
        </LegendEntry>
        <LegendEntry sign={<span className={succeededMark} />}>Slowest that succeeded</LegendEntry>
        <LegendEntry sign={<span className={failedMark} />}>Slowest that failed</LegendEntry>
        <span>
          This task runs so often that Fleet keeps only the sums of each hour and no list of single runs. Each mark is
          for {partText}.
        </span>
      </div>
    </TimeChart>
  );
}
