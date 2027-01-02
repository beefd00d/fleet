import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Card, Tag, Typography } from 'antd';
import { notificationsQuery } from '../../functions/notifications';
import type { ShownMessage } from '../../server/notifications/outbox';
import type { MessageState } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { TargetCard } from './TargetCard';

/** Where Fleet sends messages, and what it sent. */
export function NotificationsPage() {
  const {
    data: { targets, messages },
  } = useSuspenseQuery(notificationsQuery());
  return (
    <div className="flex max-w-settings flex-col gap-4">
      {targets.every(({ state }) => state === 'missing') && (
        <Alert type="info" showIcon title="Fleet sends no notifications until you enter at least one address" />
      )}
      <Typography.Paragraph type="secondary" className="mb-0">
        A new critical finding is sent immediately. Everything else that is open goes into one daily summary. Its time
        is set in <Link to="/settings/schedules">Schedules</Link>. Notifications can include machine names and what is
        wrong with them, so only use an address that you trust.
      </Typography.Paragraph>
      {targets.map((target) => (
        <TargetCard key={target.format} target={target} />
      ))}
      <Card title="Recent notifications" data-testid="messages">
        {messages.length === 0 ? (
          'No notifications sent yet.'
        ) : (
          <ul className="m-0 flex list-none flex-col gap-3 p-0">
            {messages.map((message) => (
              <MessageItem key={message.id} message={message} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

const messageStates: Readonly<Record<MessageState, { color: string; text: string }>> = {
  waiting: { color: 'processing', text: 'Waiting' },
  for_summary: { color: 'default', text: 'For the next summary' },
  in_summary: { color: 'default', text: 'In a daily summary' },
  sent: { color: 'success', text: 'Sent' },
  unknown: { color: 'warning', text: 'May not have arrived' },
  given_up: { color: 'error', text: 'Gave up' },
};

function MessageItem({ message: { title, at, state, problem } }: { message: ShownMessage }) {
  const { color, text } = messageStates[state];
  return (
    <li className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-2">
        <span className="min-w-0 break-words">{title}</span>
        <Tag color={color} className="me-0">
          {text}
        </Tag>
      </div>
      <div className="text-text-secondary">{at}</div>
      {problem && (
        <div className="break-words">
          <LinkedText text={problem} />
        </div>
      )}
    </li>
  );
}
