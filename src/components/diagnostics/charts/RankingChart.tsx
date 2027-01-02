import { Empty, Tooltip } from 'antd';
import { useId, type ReactNode } from 'react';

export interface Ranked {
  id: string;
  title: string;
  value: string;
  details: string;
  tooltip: ReactNode;
  /** Over the whole width, which is the length of the axis. */
  bar: ReactNode;
  isChosen: boolean;
  /** Missing for what the table cannot show as one. */
  onChoose?: () => void;
}

interface RankingChartProps {
  title: string;
  summary: string;
  rows: Ranked[];
  /** `place` goes from 0 to 1. */
  ticks: { label: string; place: number }[];
  axisTitle: string;
  /** What the parts of a bar mean. */
  legend: ReactNode;
  /** Said when there are no rows. */
  nothing: string;
}

/** Bars under each other, each with its name and its value in words. A click filters the table of the page. */
export function RankingChart({ title, summary, rows, ticks, axisTitle, legend, nothing }: RankingChartProps) {
  const titleId = useId();
  return (
    <figure className="m-0 flex min-w-0 flex-col gap-3" aria-labelledby={titleId}>
      <figcaption>
        <div id={titleId} className="text-base font-semibold">
          {title}
        </div>
        {rows.length > 0 && <div>{summary}</div>}
      </figcaption>
      {rows.length === 0 ? (
        <Empty description={nothing} />
      ) : (
        <>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-text-secondary">{legend}</div>
          <ol className="m-0 flex list-none flex-col gap-1 p-0" aria-label={title}>
            {rows.map((row) => (
              <li key={row.id}>
                <Row row={row} ticks={ticks} />
              </li>
            ))}
          </ol>
          <div className="ml-3 text-xs text-text-secondary" aria-hidden>
            <div className="relative h-4">
              {ticks.map(({ label, place }, index) => (
                <span
                  key={label}
                  // A phone has room for every second one.
                  className={`absolute -translate-x-1/2 whitespace-nowrap ${index % 2 === 0 ? '' : 'hidden sm:inline'}`}
                  style={{ left: `${place * 100}%` }}
                >
                  {label}
                </span>
              ))}
            </div>
            <div className="mt-1 text-center">{axisTitle}</div>
          </div>
        </>
      )}
    </figure>
  );
}

function Row({ row, ticks }: { row: Ranked; ticks: RankingChartProps['ticks'] }) {
  const content = (
    <>
      <span className="flex items-baseline justify-between gap-3">
        <span className={row.onChoose ? 'text-(--ant-color-link)' : ''}>{row.title}</span>
        <span className="font-semibold whitespace-nowrap">{row.value}</span>
      </span>
      <span className="block text-xs text-text-secondary">{row.details}</span>
      <span className="relative mt-1 block h-3">
        {ticks.map(({ label, place }) => (
          <span key={label} className="absolute inset-y-0 w-px bg-border" style={{ left: `${place * 100}%` }} />
        ))}
        {row.bar}
      </span>
    </>
  );
  // The line at the side says which one the table shows, also without the color.
  const look = `block w-full border-0 border-l-4 border-solid py-1 pl-2 text-left ${row.isChosen ? 'border-primary' : 'border-transparent'}`;
  return (
    <Tooltip title={row.tooltip}>
      {row.onChoose ? (
        <button
          type="button"
          className={`${look} cursor-pointer bg-transparent hover:bg-layout`}
          aria-pressed={row.isChosen}
          onClick={row.onChoose}
        >
          {content}
        </button>
      ) : (
        <div className={look}>{content}</div>
      )}
    </Tooltip>
  );
}
