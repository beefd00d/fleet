/** The smallest step of 1, 2 or 5 times a power of ten that leaves at most so many steps. */
function roundStep(highest: number, mostSteps: number): number {
  const raw = highest / mostSteps;
  const power = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5].find((factor) => factor * power >= raw) ?? 10) * power;
}

const mostSteps = 4;

export interface Scale {
  /** The value at the far end of the axis. */
  top: number;
  ticks: { value: number; label: string }[];
}

/** From zero to a round number. `unit` is how many of the values make one on the axis. */
export function makeScale(highest: number, { unit = 1, isWhole = false } = {}): Scale {
  const inUnits = highest > 0 ? highest / unit : 1;
  const step = Math.max(roundStep(inUnits, mostSteps), isWhole ? 1 : 0);
  const count = Math.ceil(inUnits / step - 1e-9);
  const format = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 3 });
  const ticks = Array.from({ length: count + 1 }, (_, index) => ({
    value: index * step * unit,
    label: format.format(index * step),
  }));
  return { top: count * step * unit, ticks };
}

const second = 1000;
const minute = 60 * second;
const hour = 60 * minute;
const day = 24 * hour;

const durationUnits = [
  { name: 'days', size: day, from: 4 * day },
  { name: 'hours', size: hour, from: 2 * hour },
  { name: 'minutes', size: minute, from: 2 * minute },
  { name: 'seconds', size: second, from: second },
  { name: 'milliseconds', size: 1, from: 0 },
] as const;

/** For durations in milliseconds, in the unit that suits the longest one. */
export function makeDurationScale(highest: number): Scale & { unit: string } {
  const { name, size } = durationUnits.find(({ from }) => highest >= from) ?? durationUnits[4];
  return { unit: name, ...makeScale(highest, { unit: size }) };
}

const logarithmicTicks = [
  ...[1, 10, 100].map((value) => ({ value, label: `${value} ms` })),
  ...[1, 10].map((count) => ({ value: count * second, label: `${count} s` })),
  ...[1, 10].map((count) => ({ value: count * minute, label: `${count} min` })),
  ...[1, 10].map((count) => ({ value: count * hour, label: `${count} h` })),
  ...[4, 40, 400].map((count) => ({ value: count * day, label: `${count} d` })),
];
/** So that the bar of the shortest duration can be seen. */
const shortestBar = 1.5;

/** For durations from milliseconds to hours on one axis. `place` gives a part of its length, from 0 to 1. */
export function makeLogarithmicScale(shortest: number, longest: number) {
  const first = Math.max(
    0,
    logarithmicTicks.findLastIndex(({ value }) => value * shortestBar <= shortest),
  );
  const last = logarithmicTicks.findIndex(({ value }) => value >= longest);
  const ticks = logarithmicTicks.slice(first, last === -1 ? undefined : Math.max(last, first + 1) + 1);
  const start = Math.log(ticks[0]?.value ?? 1);
  const length = Math.log(ticks.at(-1)?.value ?? 1) - start;
  const place = (value: number) => Math.min(1, Math.max(0, (Math.log(Math.max(1, value)) - start) / length));
  return { ticks, place };
}
