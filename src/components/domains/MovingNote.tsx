import { Alert } from 'antd';
import type { ReactNode } from 'react';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

/** What changing DNS does not do. Shown before a move and after it. */
export function MovingNote({
  from,
  isDone = false,
  children,
}: {
  from: string;
  isDone?: boolean;
  children?: ReactNode;
}) {
  return (
    <Alert
      type="info"
      showIcon
      title="This moves visitors, not data"
      description={
        <div className="flex flex-col items-start gap-2">
          <span>
            Changing DNS does not copy the service, its files or its database.{' '}
            {isDone
              ? `Stop anything that still writes data on ${from}.`
              : `Stop anything that writes data on ${from} before the switch.`}
          </span>
          <span>
            Some visitors keep reaching {from} until their cached DNS records expire, so keep the service running there
            for at least an hour.
          </span>
          <GuideLink to={guideLinks.movingService}>How to move a service</GuideLink>
          {children}
        </div>
      }
    />
  );
}
