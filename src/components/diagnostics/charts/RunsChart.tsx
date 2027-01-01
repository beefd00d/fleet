import { useQuery } from '@tanstack/react-query';
import { Alert, Spin } from 'antd';
import { runPointsQuery } from '../../../functions/diagnostics';
import type { RunPoints, RunPointsRequest } from '../../../shared';
import { makeDurationScale } from '../../common/chartScale';
import { drawingHeight, drawingWidth, placeTime, TimeChart } from '../../common/TimeChart';
import { describeFailure } from '../../connection/connection';
import { formatDuration } from '../diagnosticsText';
import { countOf, LegendEntry } from './chartParts';

const succeededMark = 'inline-block size-2 rounded-full bg-primary';
/** A hollow square on its corner, so that the color is not the only sign. */
const failedMark = 'inline-block size-2.5 rotate-45 border-2 border-error bg-container';

/** Since when the work of one row takes longer. */
export function RunsChart({ request }: { request: RunPointsRequest }) {
  const { data, error } = useQuery(runPointsQuery(request));
  if (error) return <Alert type="error" showIcon title={describeFailure(error)} />;
  // As high as the graph, so that the list stays where it is.
  if (!data) return <Spin className="min-h-72" />;
  if (data.points.length === 0) return <div className="text-text-secondary">No finished runs to draw in this time</div>;
  return <PointsChart data={data} />;
}

function PointsChart({ data }: { data: RunPoints }) {
  const { axis, points, waits, measured, failed, partMilliseconds, hasPauses } = data;
  const slowest = points.reduce((best, point) => (point.duration > best.duration ? point : best));
  const longestWait = Math.max(0, ...waits.map(({ waited }) => waited));
  const durations = makeDurationScale(slowest.duration);
  const waitScale = makeDurationScale(longestWait);
  const moments = [...new Set([...points, ...waits].map(({ at }) => at))].toSorted((first, second) => first - second);
  const describe = (index: number) => {
    const at = moments[index];
    const [runs, waited] = [points, waits].map((list) => list.filter((one) => one.at === at)) as [
      RunPoints['points'],
      RunPoints['waits'],
    ];
    return {
      title: (runs[0] ?? waited[0])?.text ?? '',
      lines: [
        ...runs.map(
          ({ duration, hasFailed, machineName }) =>
            `Took ${formatDuration(duration)}${hasFailed ? ', failed' : ''}${machineName ? `, ${machineName}` : ''}`,
        ),
        ...waited.map(
          ({ waited: time, machineName }) =>
            `Waited ${formatDuration(time)}${machineName && runs.length === 0 ? `, ${machineName}` : ''}`,
        ),
      ],
    };
  };
  return (
    <TimeChart
      title="Duration over time"
      summary={`${countOf(measured, 'finished run')}, ${failed} failed. Slowest: ${formatDuration(slowest.duration)} on ${slowest.text}`}
      axis={axis}
      moments={moments}
      describe={describe}
      panels={[
        {
          title: `Duration (${durations.unit})`,
          scale: durations,
          marks: points.map(({ at, duration, hasFailed }, index) => (
            <span
              key={index}
              className={`absolute -translate-x-1/2 translate-y-1/2 ${hasFailed ? `${failedMark} z-1` : succeededMark}`}
              style={{ left: `${placeTime(axis, at) * 100}%`, bottom: `${(duration / durations.top) * 100}%` }}
            />
          )),
        },
        ...(longestWait > 0
          ? [
              {
                title: `Waited before (${waitScale.unit})`,
                scale: waitScale,
                isLow: true,
                drawing: (
                  <path
                    d={waits
                      .map(({ at, waited }) => {
                        const x = (placeTime(axis, at) * drawingWidth).toFixed(1);
                        return `M${x},${drawingHeight} V${((1 - waited / waitScale.top) * drawingHeight).toFixed(1)}`;
                      })
                      .join('')}
                    stroke="var(--ant-color-text-secondary)"
                    strokeWidth="2"
                    vectorEffect="non-scaling-stroke"
                  />
                ),
              },
            ]
          : []),
      ]}
    >
      <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">
        <LegendEntry sign={<span className={succeededMark} />}>Succeeded</LegendEntry>
        <LegendEntry sign={<span className={failedMark} />}>Failed</LegendEntry>
        {partMilliseconds !== null && (
          <span>
            Too many to draw them all. For each {formatDuration(partMilliseconds)} you see the slowest run, the slowest
            failed one and the longest wait.
          </span>
        )}
        {hasPauses && <span>The durations include the pauses of the job.</span>}
      </div>
    </TimeChart>
  );
}
