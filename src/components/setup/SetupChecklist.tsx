import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Card, Result, Tag } from 'antd';
import type { ReactNode } from 'react';
import { setupQuery, skipItem } from '../../functions/setup';
import type { SetupItem, SetupStatus } from '../../shared';
import { useChange } from '../common/useChange';
import { DokployForm } from '../dokploy/DokployForm';
import { HeartbeatForm } from '../integrations/HeartbeatForm';
import { PorkbunForm } from '../integrations/PorkbunForm';
import { TailscaleForm } from '../integrations/TailscaleForm';
import { LocationLookup } from '../locationLookup/LocationLookup';
import { LogServers } from '../logServers/LogServers';
import { CentralMachineForm } from './CentralMachineForm';
import { ReservedNamesForm } from './ReservedNamesForm';

const statusTags: Record<SetupStatus, { color: string; text: string }> = {
  open: { color: 'default', text: 'To do' },
  done: { color: 'success', text: 'Done' },
  skipped: { color: 'warning', text: 'Skipped' },
};

/** The parts of the first-run setup, each with its own form. */
export function SetupChecklist() {
  const { data: setup } = useSuspenseQuery(setupQuery());
  const change = useChange();
  const statusOf = (wanted: SetupItem) => setup.progress.find(({ item }) => item === wanted)?.status ?? 'open';
  const parts: { item: SetupItem; title: string; content: ReactNode }[] = [
    { item: 'central_machine', title: 'This machine', content: <CentralMachineForm setup={setup} /> },
    {
      item: 'reserved_names',
      title: 'Reserved names',
      content: <ReservedNamesForm saved={setup.reservedNames} />,
    },
    { item: 'tailscale', title: 'Tailscale', content: <TailscaleForm /> },
    { item: 'porkbun', title: 'Porkbun', content: <PorkbunForm /> },
    { item: 'dokploy', title: 'Dokploy', content: <DokployForm /> },
    { item: 'heartbeat', title: 'Heartbeat', content: <HeartbeatForm /> },
    { item: 'log_servers', title: 'Log servers', content: <LogServers /> },
    { item: 'location_lookup', title: 'Location lookup, optional', content: <LocationLookup /> },
  ];
  return (
    <div className="flex max-w-settings flex-col gap-4">
      {parts.map(({ item, title, content }, index) => {
        const status = statusOf(item);
        return (
          <Card
            key={item}
            title={`${index + 1}. ${title}`}
            data-testid={item}
            extra={
              <>
                {status === 'open' && (
                  <Button
                    type="link"
                    size="small"
                    aria-label={`Skip ${title}`}
                    onClick={() =>
                      void change(() => skipItem({ data: { item } }), 'Skipped. You can still do it here later')
                    }
                  >
                    Skip
                  </Button>
                )}
                <Tag color={statusTags[status].color} className="me-0">
                  {statusTags[status].text}
                </Tag>
              </>
            }
          >
            {content}
          </Card>
        );
      })}
      {setup.progress.every(({ status }) => status !== 'open') && (
        <Result
          status="success"
          title="The first-run setup is finished"
          extra={<Link to="/machines/new">Add your next machine</Link>}
        />
      )}
    </div>
  );
}
