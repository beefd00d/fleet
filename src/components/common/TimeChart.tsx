import { useState, type KeyboardEvent, type ReactNode } from 'react';
import type { TimeAxis } from '../../shared';
import type { Scale } from './chartScale';

/** What the drawing of a panel is made in. It is stretched to the room there is, so lines need `vectorEffect`. */
export const drawingWidth = 1000;
export const drawingHeight = 100;

export const placeTime = ({ since, until }: TimeAxis, at: number) => (at - since) / (until - since);

const percent = (part: number) => `${part * 100}%`;

interface TimePanel {
  /** With the unit. */
  title: string;
  scale: Scale;
  /** SVG in the size of `drawingWidth` and `drawingHeight`. */
  drawing?: ReactNode;
  /** HTML over it, for what must not be stretched. */
  marks?: ReactNode;
  isLow?: boolean;
}

interface TimeChartProps {
  title: string;
  /** What the picture says, for who cannot see it and for who has no time. */
  summary: string;
  axis: TimeAxis;
  /** One under the other with the same time. Never two units in one. */
  panels: TimePanel[];
  /** Where the pointer stops, the earliest first. */
  moments: number[];
  describe: (index: number) => { title: string; lines: string[] };
  children?: ReactNode;
}

/** Values over time. The look of every such graph is here. */
export function TimeChart({ title, summary, axis, panels, moments, describe, children }: TimeChartProps) {
  const [pointed, setPointed] = useState<number | null>(null);
  const last = moments.length - 1;
  // Another period can have fewer moments.
  const index = pointed === null ? null : Math.min(pointed, last);
  const shown = index !== null && moments[index] !== undefined ? { ...describe(index), at: moments[index] } : null;
  const shownPlace = shown && placeTime(axis, shown.at);
  const pointAt = (clientX: number, box: DOMRect) => {
    const at = axis.since + ((clientX - box.left) / box.width) * (axis.until - axis.since);
    const distance = (moment: number | undefined) => Math.abs((moment ?? Infinity) - at);
    setPointed(moments.reduce((best, moment, next) => (distance(moment) < distance(moments[best]) ? next : best), 0));
  };
  const moveByKey = (event: KeyboardEvent) => {
    const present = index ?? last;
    const target = { ArrowLeft: present - 1, ArrowRight: present + 1, Home: 0, End: last }[event.key];
    if (target === undefined) return;
    event.preventDefault();
    setPointed(Math.min(last, Math.max(0, target)));
  };
  const textOf = (one: number) => {
    const { title: moment, lines } = describe(one);
    return [moment, ...lines].join(', ');
  };
  return (
    <figure className="m-0 min-w-0" aria-label={title}>
      <figcaption>
        <div className="font-semibold">{title}</div>
        <div>{summary}</div>
      </figcaption>
      {children}
      <div className="relative mt-2">
        <div role="img" aria-label={`${title}. ${summary}`}>
          {panels.map((panel) => (
            <Panel key={panel.title} panel={panel} axis={axis} />
          ))}
          <div className="relative ml-10 h-5 text-xs text-text-secondary">
            {axis.ticks.map(({ at, label, isMajor }) => (
              <span
                key={at}
                className={`absolute top-1 -translate-x-1/2 whitespace-nowrap ${isMajor ? '' : 'hidden md:inline'}`}
                style={{ left: percent(placeTime(axis, at)) }}
              >
                {label}
              </span>
            ))}
          </div>
        </div>
        {last >= 0 && (
          <div
            className="absolute inset-0"
            role="slider"
            tabIndex={0}
            aria-label={`Values of ${title}`}
            aria-valuemin={0}
            aria-valuemax={last}
            aria-valuenow={index ?? last}
            aria-valuetext={textOf(index ?? last)}
            onBlur={() => setPointed(null)}
            onKeyDown={moveByKey}
          >
            <div
              className="absolute inset-y-0 right-0 left-10 touch-pan-y"
              onPointerDown={({ clientX, currentTarget }) => pointAt(clientX, currentTarget.getBoundingClientRect())}
              onPointerMove={({ clientX, currentTarget }) => pointAt(clientX, currentTarget.getBoundingClientRect())}
              onPointerLeave={({ pointerType }) => pointerType === 'mouse' && setPointed(null)}
            >
              {shown && shownPlace !== null && (
                <>
                  <div className="absolute top-5 bottom-5 w-px bg-text" style={{ left: percent(shownPlace) }} />
                  <div
                    className="pointer-events-none absolute top-5 z-10 mx-2 w-max max-w-3/5 rounded-lg border border-border bg-container px-2 py-1 text-xs shadow-md"
                    style={shownPlace < 0.5 ? { left: percent(shownPlace) } : { right: percent(1 - shownPlace) }}
                  >
                    {shown.lines.map((line, position) => (
                      <div key={position} className="font-semibold">
                        {line}
                      </div>
                    ))}
                    <div className="text-text-secondary">{shown.title}</div>
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </figure>
  );
}

function Panel({ panel: { title, scale, drawing, marks, isLow }, axis }: { panel: TimePanel; axis: TimeAxis }) {
  return (
    <>
      <div className="h-5 text-xs text-text-secondary">{title}</div>
      <div className={`relative mt-1 mb-2 ml-10 ${isLow ? 'h-16' : 'h-36'}`}>
        {scale.ticks.map(({ value, label }) => (
          <div key={value} className="absolute inset-x-0" style={{ bottom: percent(value / scale.top) }}>
            <div className="border-t border-border" />
            <span className="absolute right-full mr-1.5 -translate-y-1/2 text-xs text-text-secondary">{label}</span>
          </div>
        ))}
        {axis.ticks.map(({ at, isMajor }) => (
          <div
            key={at}
            className={`absolute bottom-0 h-1.5 w-px bg-text-secondary ${isMajor ? '' : 'hidden md:block'}`}
            style={{ left: percent(placeTime(axis, at)) }}
          />
        ))}
        {drawing && (
          <svg
            aria-hidden
            className="absolute inset-0 size-full overflow-visible"
            viewBox={`0 0 ${drawingWidth} ${drawingHeight}`}
            preserveAspectRatio="none"
          >
            {drawing}
          </svg>
        )}
        {marks}
      </div>
    </>
  );
}
