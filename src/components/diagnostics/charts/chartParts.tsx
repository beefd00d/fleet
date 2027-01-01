import type { ReactNode } from 'react';

/** With stripes, so that the color is not the only sign. */
export const failedFill = {
  background: 'repeating-linear-gradient(135deg, var(--ant-color-error) 0 3px, var(--ant-color-bg-container) 3px 5px)',
  border: '1px solid var(--ant-color-error)',
};

export function LegendEntry({ sign, children }: { sign: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      {sign}
      {children}
    </span>
  );
}

const numbers = new Intl.NumberFormat('en-US');
export const countOf = (count: number, one: string, several = `${one}s`) =>
  `${numbers.format(count)} ${count === 1 ? one : several}`;

export const kindLabels = { tasks: 'Scheduled task', jobs: 'Job' } as const;
