import type { MachineSummary } from '../../server/machines/listMachines';
import { TimedValue } from '../common/TimedValue';
import { specText } from './machineText';

interface UsageTextProps {
  machine: MachineSummary;
  write: Parameters<typeof specText>[1];
}

/** What a machine uses of what it has. Old numbers stay, and say that they are old. */
export function UsageText({ machine, write }: UsageTextProps) {
  const text = specText(machine, write);
  const { usage } = machine;
  if (!usage || usage.isCurrent) return text;
  return (
    <>
      <TimedValue timeText={`Read ${usage.readAt}`}>{text}</TimedValue>
      <div className="text-xs text-text-secondary">Old data</div>
    </>
  );
}
