import { slowerPercent } from '../../../shared';
import { makeId, type Judge } from '../observation';

const hundredPercent = 100;
const format = (value: number) => String(Number(value.toPrecision(3)));
const likelyCauses =
  'Likely causes: other customers on the same host take more CPU time (high steal), a worn disk, a RAID array that is being rebuilt, ' +
  'heat, or a change by the provider. The Benchmarks tab of the machine shows the steal of each run.';

export const judgeBenchmarks: Judge = ({ slowResults }) => {
  if (!slowResults) return null;
  return {
    items: slowResults.map(({ key, title, unit, value, baseline }) => ({
      id: makeId('benchmark', key),
      value: `${title}: ${format(value)} ${unit}, ${Math.round((Math.abs(value - baseline) / baseline) * hundredPercent)}% ${unit === 'ms' ? 'longer' : 'less'} than usual`,
      expected: `About ${format(baseline)} ${unit}`,
      severity: 'warning',
      meaning: `More than ${slowerPercent}% worse than in the first runs, in every run for a week or longer. ${likelyCauses}`,
    })),
    problem: null,
    notChecked: null,
  };
};
