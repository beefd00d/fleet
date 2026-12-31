import { Card, Statistic } from 'antd';
import type { MachineSummary } from '../../server/machines/listMachines';
import { formatPrice, healthStatusLabels, isRented, notMonitoredText, type HealthStatus } from '../../shared';

// The order of the spec. `unknown` is added, because the numbers would not add up without it.
const statusesShown = ['healthy', 'warning', 'at_risk', 'down', 'unknown'] as const satisfies HealthStatus[];

/** The numbers above the list. They are about all machines, whatever the list is filtered to. */
export function SummaryStrip({ machines }: { machines: MachineSummary[] }) {
  const inUse = machines.filter(({ lifecycle }) => lifecycle !== 'retired');
  // One that is at risk and down counts for both.
  const having = (status: MachineSummary['status']) =>
    machines.filter((machine) => machine.status === status || (status === 'down' && machine.isDown));
  const count = (status: MachineSummary['status']) => having(status).length;
  const switchedOff = count('offline');
  const isNothingMonitored = having('unknown').every(({ reasons }) => reasons.includes(notMonitoredText));
  const priced = inUse.flatMap(({ monthlyCents }) => (monthlyCents === null ? [] : [monthlyCents]));
  // Something that is not rented costs nothing unless a price was entered.
  const withoutPrice = inUse.filter((machine) => machine.monthlyCents === null && isRented(machine)).length;
  const numbers = [
    { title: 'Machines', value: inUse.length, note: switchedOff === 0 ? undefined : `${switchedOff} switched off` },
    ...statusesShown.map((status) => ({
      title: healthStatusLabels[status],
      value: count(status),
      note: status === 'unknown' && count(status) > 0 && isNothingMonitored ? notMonitoredText : undefined,
    })),
    { title: 'Waiting for IP', value: count('awaiting_ip') },
    {
      title: 'Per month',
      value: priced.length === 0 ? 'Unknown' : formatPrice(priced.reduce((sum, cents) => sum + cents, 0)),
      note: withoutPrice === 0 ? undefined : `${withoutPrice} without a price`,
    },
  ];
  return (
    // By the width of the strip and not of the screen, because the menu beside it can be open or closed. In narrower
    // cards a title wraps, and its number is no longer in line with the others.
    <div className="@container mb-4">
      <ul
        className="m-0 grid list-none grid-cols-2 gap-2 p-0 @min-[480px]:grid-cols-4 @min-[960px]:grid-cols-8"
        aria-label="Summary"
      >
        {numbers.map(({ title, value, note }) => (
          <li key={title}>
            <Card size="small" className="h-full text-center" classNames={{ body: 'px-2' }}>
              <Statistic title={title} value={value} styles={{ content: { fontSize: 20 } }} />
              {note && <div className="text-xs text-text-secondary">{note}</div>}
            </Card>
          </li>
        ))}
      </ul>
    </div>
  );
}
