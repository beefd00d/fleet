import {
  AppstoreOutlined,
  CloudDownloadOutlined,
  DashboardOutlined,
  FieldTimeOutlined,
  GlobalOutlined,
  MenuOutlined,
  PlusCircleOutlined,
  RadarChartOutlined,
  ReadOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
} from '@ant-design/icons';
import { ProLayout } from '@ant-design/pro-components';
import { Link, useRouterState } from '@tanstack/react-router';
import { Button } from 'antd';
import { useState, type ReactNode } from 'react';
import { NotificationBell } from './notifications/NotificationBell';

/** The menu. A page is added here together with its route, never before it exists. */
const navigation = [
  // ProLayout gives every other entry its path as key.
  { path: '/', key: '/', name: 'Dashboard', icon: <DashboardOutlined /> },
  { path: '/machines/new', name: 'Add a machine', icon: <PlusCircleOutlined /> },
  { path: '/checks', name: 'Checks', icon: <SafetyCertificateOutlined /> },
  { path: '/services', name: 'Services', icon: <AppstoreOutlined /> },
  { path: '/uptime', name: 'Uptime', icon: <FieldTimeOutlined /> },
  { path: '/domains', name: 'Domains', icon: <GlobalOutlined /> },
  { path: '/updates', name: 'Updates', icon: <CloudDownloadOutlined /> },
  { path: '/discovered', name: 'Discovered', icon: <RadarChartOutlined /> },
  { path: '/guides', name: 'Guides', icon: <ReadOutlined /> },
  {
    path: '/settings',
    name: 'Settings',
    icon: <SettingOutlined />,
    routes: [
      { path: '/settings/setup', name: 'Setup' },
      { path: '/settings/updates', name: 'Updates' },
      { path: '/settings/backups', name: 'Backups' },
      { path: '/settings/integrations', name: 'Integrations' },
      { path: '/settings/checks', name: 'Checks' },
      { path: '/settings/schedules', name: 'Schedules' },
      { path: '/settings/notifications', name: 'Notifications' },
      { path: '/settings/health', name: 'Health limits' },
      { path: '/settings/benchmarks', name: 'Benchmarks' },
      { path: '/settings/diagnostics', name: 'Diagnostics' },
    ],
  },
];

/** The entry of a page and the group that holds it. */
const menuKeysFor = (pathname: string) =>
  navigation.flatMap(({ path, routes = [] }) => {
    if (path === pathname) return [path];
    return routes.some((route) => route.path === pathname) ? [path, pathname] : [];
  });

/**
 * What ProLayout finds out only in the browser is given to it here: whether the menu is wide, what is open and what is
 * selected. Otherwise the server sends a narrow menu, and the whole page moves when it opens.
 */
export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const menuKeys = menuKeysFor(pathname);
  const [openKeys, setOpenKeys] = useState<string[] | false>(menuKeys);
  return (
    <ProLayout
      title="Fleet"
      logo={false}
      layout="mix"
      fixSiderbar
      defaultCollapsed={false}
      breakpoint="md"
      selectedKeys={menuKeys}
      openKeys={openKeys}
      onOpenChange={setOpenKeys}
      location={{ pathname }}
      route={{ path: '/', routes: [...navigation] }}
      menuItemRender={({ path, isMobile, onClick }, content) => (
        // On a phone the menu covers the page.
        <Link to={path} onClick={isMobile ? onClick : undefined}>
          {content}
        </Link>
      )}
      // Only the pages of a group of the menu have a breadcrumb, and a group has no page. ProLayout would make it a link.
      itemRender={({ title }) => title}
      // ProLayout adds a button like this one only when its script finds a phone. This one is there from the start.
      headerContentRender={({ onCollapse }) => (
        <div className="flex h-full items-center">
          <div className="flex items-center gap-2 md:hidden">
            <Button
              type="text"
              icon={<MenuOutlined />}
              aria-label="Open the menu"
              onClick={() => onCollapse?.(false)}
            />
            <Link to="/" className="text-base font-semibold text-text">
              Fleet
            </Link>
          </div>
          <div className="ms-auto flex">
            <NotificationBell />
          </div>
        </div>
      )}
      headerTitleRender={(_logo, title) => <Link to="/">{title}</Link>}
      pageTitleRender={false}
    >
      {children}
    </ProLayout>
  );
}
