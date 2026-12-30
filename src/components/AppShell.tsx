import { CheckSquareOutlined, DashboardOutlined, PlusCircleOutlined, SettingOutlined } from '@ant-design/icons';
import { ProLayout } from '@ant-design/pro-components';
import { Link, useRouterState } from '@tanstack/react-router';
import type { ReactNode } from 'react';

/** The menu. A page is added here together with its route, never before it exists. */
const navigation = [
  { path: '/', name: 'Dashboard', icon: <DashboardOutlined /> },
  { path: '/machines/new', name: 'Add a machine', icon: <PlusCircleOutlined /> },
  { path: '/setup', name: 'First-run setup', icon: <CheckSquareOutlined /> },
  {
    path: '/settings',
    name: 'Settings',
    icon: <SettingOutlined />,
    routes: [
      { path: '/settings/updates', name: 'Updates' },
      { path: '/settings/backups', name: 'Backups' },
      { path: '/settings/integrations', name: 'Integrations' },
    ],
  },
];

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  return (
    <ProLayout
      title="Fleet"
      logo={false}
      layout="mix"
      fixSiderbar
      location={{ pathname }}
      route={{ path: '/', routes: [...navigation] }}
      menuItemRender={(item, content) => <Link to={item.path}>{content}</Link>}
      headerTitleRender={(_logo, title) => <Link to="/">{title}</Link>}
      pageTitleRender={false}
    >
      {children}
    </ProLayout>
  );
}
