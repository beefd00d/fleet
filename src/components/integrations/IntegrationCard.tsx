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
  /** Names the card and its state for the browser tests. */
  name: string;
  children: ReactNode;
}

/** One outside service. Its state is in the title bar, so the body only holds what the owner reads or does. */
export function IntegrationCard({ title, name, status, testedAt, children }: IntegrationCardProps) {
  return (
    <Card
      title={title}
      data-testid={name}
      className="max-w-settings"
      extra={
        <span className="flex flex-wrap items-center justify-end gap-x-2">
          {testedAt && <Typography.Text type="secondary">Tested {testedAt}</Typography.Text>}
          <Tag color={status.color} className="me-0" data-testid={`${name}-state`}>
            {status.text}
          </Tag>
        </span>
      }
    >
      {children}
    </Card>
  );
}
