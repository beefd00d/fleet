import { BellOutlined } from '@ant-design/icons';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from '@tanstack/react-router';
import { Badge, Button, Drawer } from 'antd';
import { useEffect, useState } from 'react';
import { unreadCountQuery } from '../../functions/notifications';
import { MarkAllRead, NotificationPanel } from './NotificationPanel';
import { useSessionLog } from './sessionLog';

const panelWidth = 520;

/** In the title bar of every page. The number comes after the page, so that no page waits for it. */
export function NotificationBell() {
  const [isOpen, setIsOpen] = useState(false);
  const router = useRouter();
  const { data: unreadSaved = 0 } = useQuery(unreadCountQuery());
  const unread = unreadSaved + useSessionLog().filter(({ isRead }) => !isRead).length;
  // A link or a fix in the panel opens another page, and the panel would cover it.
  useEffect(() => router.subscribe('onBeforeNavigate', () => setIsOpen(false)), [router]);
  return (
    <>
      <Button
        type="text"
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        aria-haspopup="dialog"
        icon={
          <Badge count={unread} size="small">
            <BellOutlined className="text-lg" />
          </Badge>
        }
        onClick={() => setIsOpen(true)}
      />
      <Drawer
        title="Notifications"
        open={isOpen}
        onClose={() => setIsOpen(false)}
        size={panelWidth}
        styles={{ wrapper: { maxWidth: '100%' } }}
        extra={<MarkAllRead isDisabled={unread === 0} />}
        destroyOnHidden
      >
        <NotificationPanel />
      </Drawer>
    </>
  );
}
