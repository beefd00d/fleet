import { Card, Tag, Typography } from 'antd';
import type { ReactNode } from 'react';

export interface IntegrationStatus {
  color: 'default' | 'success' | 'warning' | 'error';
  text: string;
}

interface IntegrationCardProps {
  title: string;
  status: IntegrationStatus;
  testedAt?: string | null;
  /** Names the card and its state for the browser tests, and the card for links to it. */
  name: string;
  children: ReactNode;
}

/** One outside service. Its state is in the title bar, so the body only holds what the owner reads or does. */
export function IntegrationCard({ title, name, status, testedAt, children }: IntegrationCardProps) {
  return (
    <Card
      // The time is part of the title, where it wraps below the name on a phone. Beside the state it left the name no room there.
      title={
        <span className="flex flex-wrap items-baseline justify-between gap-x-2">
          <span>{title}</span>
          {testedAt && (
            <Typography.Text type="secondary" className="text-sm font-normal">
              Tested {testedAt}
            </Typography.Text>
          )}
        </span>
      }
      id={`${name}-card`}
      data-testid={name}
      className="max-w-settings scroll-mt-20"
      extra={
        <Tag color={status.color} className="me-0" data-testid={`${name}-state`}>
          {status.text}
        </Tag>
      }
    >
      {children}
    </Card>
  );
}
