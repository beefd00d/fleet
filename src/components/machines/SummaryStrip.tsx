import { Card, Statistic } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { formatPrice, healthStatusLabels, type HealthStatus } from '../../shared';

// The order of the spec. `unknown` is added, because the numbers would not add up without it.
const statusesShown = ['healthy', 'warning', 'at_risk', 'down', 'unknown'] as const satisfies HealthStatus[];

/** The numbers above the list. They are about all machines, whatever the list is filtered to. */
export function SummaryStrip({ machines }: { machines: MachineSummary[] }) {
  const inUse = machines.filter(({ lifecycle }) => lifecycle !== 'retired');
  const count = (status: MachineSummary['status']) => machines.filter((machine) => machine.status === status).length;
  const priced = inUse.flatMap(({ monthlyCents }) => (monthlyCents === null ? [] : [monthlyCents]));
  const withoutPrice = inUse.length - priced.length;
  const numbers = [
    { title: 'Machines', value: inUse.length },
    ...statusesShown.map((status) => ({ title: healthStatusLabels[status], value: count(status) })),
    { title: 'Waiting for IP', value: count('awaiting_ip') },
    {
      title: withoutPrice === 0 ? 'Per month' : `Per month, ${withoutPrice} without a price`,
      value: priced.length === 0 ? 'Unknown' : formatPrice(priced.reduce((sum, cents) => sum + cents, 0)),
    },
  ];
  return (
    <Card size="small" className="mb-4">
      <ul className="m-0 grid list-none grid-cols-2 gap-3 p-0 sm:grid-cols-4 xl:grid-cols-8" aria-label="Summary">
        {numbers.map(({ title, value }) => (
          <li key={title}>
            <Statistic title={title} value={value} styles={{ content: { fontSize: 20 } }} />
          </li>
        ))}
      </ul>
    </Card>
  );
}
