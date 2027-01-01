import { useState } from 'react';
import type { BenchmarkMetric } from '../../server/benchmarks/readBenchmarks';

type Point = BenchmarkMetric['points'][number];

const width = 320;
const height = 120;
const left = 44;
const right = 10;
const top = 10;
const bottom = 8;
const markerRadius = 4;
const room = 1.1;

/** At most three digits that matter, so 12345 is 12,300 and 0.0753 stays as it is. */
export const formatValue = (value: number) =>
  new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 }).format(value);

/** The line breaks where a change of the test began a new baseline, because the values before it cannot be compared. */
function splitLines(points: Point[]): Point[][] {
  const lines: Point[][] = [];
  for (const point of points) {
    const last = lines.at(-1);
    if (!last || point.isNewBaseline) lines.push([point]);
    else last.push(point);
  }
  return lines;
}

/** One value over time. Each has a chart of its own, because they have different units. */
export function MetricChart({
  metric: { title, unit, points, gaps, baseline, isHigherBetter },
}: {
  metric: BenchmarkMetric;
}) {
  const [shownTime, setShownTime] = useState<number | null>(null);
  const [firstPoint, lastPoint] = [points[0], points.at(-1)];
  const lastGap = gaps.at(-1);
  if (!firstPoint || !lastPoint) {
    return (
      <figure className="m-0 min-w-0">
        <figcaption>
          <div className="font-semibold">{title}</div>
          <div>{lastGap?.reason}</div>
          <div className="text-text-secondary">{lastGap?.at}</div>
        </figcaption>
      </figure>
    );
  }
  const highest = Math.max(...points.map(({ value }) => value), baseline ?? 0) * room || 1;
  const duration = lastPoint.time - firstPoint.time;
  const placeX = ({ time }: Point) =>
    duration === 0 ? (left + width - right) / 2 : left + ((time - firstPoint.time) / duration) * (width - left - right);
  const placeY = (value: number) => top + (1 - value / highest) * (height - top - bottom);
  const firstOfBaseline = points.findLast(({ isNewBaseline }) => isNewBaseline) ?? firstPoint;
  const shown = points.find(({ time }) => time === shownTime) ?? lastPoint;
  const showNearest = (clientX: number, chart: SVGSVGElement) => {
    const box = chart.getBoundingClientRect();
    const x = ((clientX - box.left) / box.width) * width;
    const nearest = points.reduce((best, point) =>
      Math.abs(placeX(point) - x) < Math.abs(placeX(best) - x) ? point : best,
    );
    setShownTime(nearest.time);
  };
  return (
    <figure className="m-0 min-w-0">
      <figcaption>
        <div className="font-semibold">{title}</div>
        <div>
          {formatValue(shown.value)} {unit}
          {shown.seconds !== null && <span className="text-text-secondary"> over {formatValue(shown.seconds)} s</span>}
          {shown.isSlow && ' · slower than usual'}
          {!isHigherBetter && <span className="text-text-secondary"> · less is better</span>}
        </div>
        <div className="text-text-secondary">
          {shown.at}
          {shown.isTooShort && ' · not judged, because the test was too short'}
          {shown.isNewBaseline && ' · new baseline, because the test changed'}
        </div>
        {lastGap && lastGap.time > lastPoint.time && (
          <div>
            {lastGap.at}: {lastGap.reason}
          </div>
        )}
      </figcaption>
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full"
        role="img"
        aria-label={`${title}: ${points.length} ${points.length === 1 ? 'run' : 'runs'}, last ${formatValue(lastPoint.value)} ${unit}. The table has every value`}
        onPointerMove={({ clientX, currentTarget }) => showNearest(clientX, currentTarget)}
        onPointerLeave={() => setShownTime(null)}
      >
        {[0, highest / room].map((value) => (
          <g key={value}>
            <line x1={left} x2={width - right} y1={placeY(value)} y2={placeY(value)} stroke="var(--ant-color-border)" />
            <text
              x={left - 6}
              y={placeY(value)}
              dy="0.32em"
              textAnchor="end"
              fontSize="10"
              fill="var(--ant-color-text-secondary)"
            >
              {formatValue(value)}
            </text>
          </g>
        ))}
        {baseline !== null && (
          <line
            x1={points.length === 1 ? left : placeX(firstOfBaseline)}
            x2={width - right}
            y1={placeY(baseline)}
            y2={placeY(baseline)}
            stroke="var(--ant-color-text-secondary)"
            strokeDasharray="4 4"
          />
        )}
        {points
          .filter(({ isNewBaseline }) => isNewBaseline)
          .map((point) => (
            <line
              key={point.time}
              x1={placeX(point)}
              x2={placeX(point)}
              y1={top}
              y2={height - bottom}
              stroke="var(--ant-color-text-secondary)"
            />
          ))}
        {splitLines(points).map((line) => (
          <polyline
            key={line[0]?.time}
            points={line.map((point) => `${placeX(point)},${placeY(point.value)}`).join(' ')}
            fill="none"
            stroke="var(--ant-color-primary)"
            strokeWidth="2"
            strokeLinejoin="round"
          />
        ))}
        {points.map((point) => (
          <circle
            key={point.time}
            cx={placeX(point)}
            cy={placeY(point.value)}
            r={point === shown ? markerRadius + 1 : markerRadius}
            // A slow one is hollow as well, so that the color is not the only sign.
            fill={point.isSlow ? 'var(--ant-color-bg-container)' : 'var(--ant-color-primary)'}
            stroke={point.isSlow ? 'var(--ant-color-warning)' : 'var(--ant-color-bg-container)'}
            strokeWidth="2"
          />
        ))}
      </svg>
    </figure>
  );
}
