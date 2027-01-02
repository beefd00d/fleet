import { Tag, Typography } from 'antd';
import type { ReactNode } from 'react';
import type { IntegrationStatus } from '../integrations/IntegrationCard';

interface LookupPartProps {
  title: string;
  /** Names the part and its state for the browser tests. */
  name: string;
  status: IntegrationStatus;
  testedAt?: string | null | undefined;
  children: ReactNode;
}

/** One service or database of the location lookup, with its own state. */
export function LookupPart({ title, name, status, testedAt, children }: LookupPartProps) {
  return (
    <section data-testid={name} aria-label={title} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="m-0 text-base font-semibold">{title}</h3>
        <span className="flex flex-wrap items-center gap-x-2">
          {testedAt && (
            <Typography.Text type="secondary" className="text-sm">
              Tested {testedAt}
            </Typography.Text>
          )}
          <Tag color={status.color} className="me-0" data-testid={`${name}-state`}>
            {status.text}
          </Tag>
        </span>
      </div>
      {children}
    </section>
  );
}
