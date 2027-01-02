import { Card, Typography } from 'antd';
import { taskDefinitions, type DiagnosticView, type TypicalRun, type WorkTimes } from '../../../shared';
import { makeDurationScale, makeLogarithmicScale } from '../../common/chartScale';
import { approximately, formatDuration } from '../diagnosticsText';
import { countOf, failedFill, kindLabels, LegendEntry } from './chartParts';
import { RankingChart } from './RankingChart';

/** With fewer, the median is little more than a single run. */
const fewRuns = 3;

interface Chosen {
  /** A table of one machine has other numbers than the bars. */
  machine?: string | null;
  view: DiagnosticView;
  work: string | null;
}

interface WorkTimesChartsProps {
  times: WorkTimes;
  chosen: Chosen;
  onChoose: (chosen: { view: Exclude<DiagnosticView, 'steps'>; work: string }) => void;
}

/** What takes much time in total, beside what takes long each time. */
export function WorkTimesCharts({ times, chosen, onChoose }: WorkTimesChartsProps) {
  const { paused, pollsCountedSince } = times;
  return (
    <Card>
      <div className="grid gap-x-10 gap-y-8 lg:grid-cols-2">
        <TotalTimes {...{ times, chosen, onChoose }} />
        <TypicalRuns {...{ times, chosen, onChoose }} />
      </div>
      <Typography.Paragraph type="secondary" className="mt-6 mb-0">
        All machines combined. Select a bar to show only that work in the table. Not counted: runs that were skipped,
        cancelled or interrupted, or are still running.
        {paused.length > 0 &&
          ` Left out, because they pause and Fleet does not record how long: ${paused
            .map(({ title, runs }) => `${title} (${countOf(runs, 'run')})`)
            .join(', ')}.`}
        {pollsCountedSince &&
          ` Frequent polls, such as ${taskDefinitions.pulse_read.title} and ${taskDefinitions.tailscale_read.title}, are counted since ${pollsCountedSince}.`}
      </Typography.Paragraph>
    </Card>
  );
}

const isChosen = (chosen: Chosen, { view, work }: Chosen) =>
  !chosen.machine && chosen.view === view && chosen.work === work;

function TotalTimes({ times: { totals, rest }, chosen, onChoose }: WorkTimesChartsProps) {
  const first = totals[0];
  const totalOf = (spent: { succeededTime: number; failedTime: number }) => spent.succeededTime + spent.failedTime;
  const rows = [
    ...totals.map((kind) => ({
      ...kind,
      id: `${kind.view} ${kind.work}`,
      label: kindLabels[kind.view],
      isChosen: isChosen(chosen, kind),
      onChoose: () => onChoose(kind),
    })),
    ...(rest
      ? [
          {
            ...rest,
            id: 'rest',
            title: 'Everything else',
            label: countOf(rest.kinds, 'other type of work', 'other types of work'),
            isChosen: false,
          },
        ]
      : []),
  ];
  const { top, ticks, unit } = makeDurationScale(Math.max(0, ...rows.map(totalOf)));
  const widthOf = (time: number) => `${(time / top) * 100}%`;
  return (
    <RankingChart
      title="Where the time goes"
      summary={
        first ? `Most time: ${first.title}, ${formatDuration(totalOf(first))} in ${countOf(first.runs, 'run')}` : ''
      }
      nothing="No finished runs in this period"
      axisTitle={`Total time of all runs (${unit})`}
      ticks={ticks.map(({ value, label }) => ({ label, place: value / top }))}
      legend={
        <>
          <LegendEntry sign={<span className="inline-block h-2.5 w-4 rounded-xs bg-primary" />}>Succeeded</LegendEntry>
          <LegendEntry sign={<span className="inline-block h-2.5 w-4 rounded-xs" style={failedFill} />}>
            Failed
          </LegendEntry>
        </>
      }
      rows={rows.map((row) => ({
        id: row.id,
        title: row.title,
        value: formatDuration(totalOf(row)),
        details: [
          row.label,
          countOf(row.runs, 'run'),
          ...(row.failedRuns > 0 ? [`${row.failedRuns} failed (${formatDuration(row.failedTime)})`] : []),
        ].join(' · '),
        tooltip: (
          <>
            <div>
              Succeeded: {formatDuration(row.succeededTime)} in {countOf(row.runs - row.failedRuns, 'run')}
            </div>
            <div>
              Failed: {formatDuration(row.failedTime)} in {countOf(row.failedRuns, 'run')}
            </div>
          </>
        ),
        bar: (
          <span className="absolute inset-0 flex gap-0.5">
            {row.succeededTime > 0 && (
              <span className="min-w-0.5 rounded-r-xs bg-primary" style={{ width: widthOf(row.succeededTime) }} />
            )}
            {row.failedTime > 0 && (
              <span className="min-w-1 rounded-r-xs" style={{ ...failedFill, width: widthOf(row.failedTime) }} />
            )}
          </span>
        ),
        isChosen: row.isChosen,
        ...('onChoose' in row && { onChoose: row.onChoose }),
      }))}
    />
  );
}

const medianText = ({ median, isApproximate }: TypicalRun) =>
  isApproximate ? approximately(formatDuration(median)) : formatDuration(median);

function TypicalRuns({ times: { typical, fasterKinds }, chosen, onChoose }: WorkTimesChartsProps) {
  const first = typical[0];
  const { ticks, place } = makeLogarithmicScale(
    Math.min(...typical.map(({ median }) => median)),
    Math.max(...typical.map(({ percentile95 }) => percentile95)),
  );
  return (
    <RankingChart
      title="Longest typical run"
      summary={
        first
          ? `Longest: ${first.title}, ${medianText(first)}, the median of ${first.runs < fewRuns ? 'only ' : ''}${countOf(first.runs, 'successful run')}`
          : ''
      }
      nothing="No successful runs in this period"
      axisTitle="Time of one run (logarithmic scale: read the axis, do not compare bar lengths)"
      ticks={ticks.map(({ value, label }) => ({ label, place: place(value) }))}
      legend={
        <>
          <LegendEntry sign={<span className="inline-block h-2.5 w-4 rounded-xs bg-primary" />}>Median</LegendEntry>
          <LegendEntry sign={<span className="inline-block h-3 border-l-2 border-text" />}>95%</LegendEntry>
          <LegendEntry
            sign={<span className="inline-block h-2.5 w-4 rounded-xs border border-dashed border-primary" />}
          >
            Fewer than {fewRuns} runs
          </LegendEntry>
          <span>
            Successful runs only. The table also counts failed runs.
            {typical.some(({ isApproximate }) => isApproximate) && ' Values marked ≈ are within 6%.'}
            {fasterKinds > 0 && ` ${countOf(fasterKinds, 'faster type of work', 'faster types of work')} not shown.`}
          </span>
        </>
      }
      rows={typical.map((kind) => {
        const { median, percentile95, runs, isApproximate } = kind;
        const percentileText = isApproximate
          ? approximately(formatDuration(percentile95))
          : formatDuration(percentile95);
        const [start, end] = [place(median), place(percentile95)];
        return {
          id: `${kind.view} ${kind.work}`,
          title: kind.title,
          value: medianText(kind),
          details: [
            kindLabels[kind.view],
            `${runs < fewRuns ? 'only ' : ''}${countOf(runs, 'run')}`,
            `95% within ${percentileText}`,
          ].join(' · '),
          tooltip: (
            <>
              <div>Median: {medianText(kind)}</div>
              <div>95%: {percentileText}</div>
              <div>{countOf(runs, 'successful run')}</div>
            </>
          ),
          bar: (
            <>
              <span
                className={`absolute inset-y-0 left-0 rounded-r-xs ${runs < fewRuns ? 'border border-dashed border-primary' : 'bg-primary'}`}
                style={{ width: `${start * 100}%` }}
              />
              <span
                className="absolute top-1/2 h-px bg-text"
                style={{ left: `${start * 100}%`, width: `${(end - start) * 100}%` }}
              />
              <span className="absolute inset-y-0 w-0.5 -translate-x-1/2 bg-text" style={{ left: `${end * 100}%` }} />
            </>
          ),
          isChosen: isChosen(chosen, kind),
          onChoose: () => onChoose(kind),
        };
      })}
    />
  );
}
