import { Tooltip } from 'antd';
import type { ReactNode } from 'react';

/**
 * A value that was read at some time. The time is in a tooltip, and a dotted underline says that there is one.
 * Use it wherever a time, or something else that is rarely needed, would otherwise stand in brackets after a value.
 */
export function TimedValue({ children, timeText }: { children: ReactNode; timeText: string }) {
  return (
    <Tooltip title={timeText}>
      <span tabIndex={0} className="cursor-help underline decoration-dotted underline-offset-4">
        {children}
      </span>
    </Tooltip>
  );
}
