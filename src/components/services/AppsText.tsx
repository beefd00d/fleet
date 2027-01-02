import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Popover, Spin } from 'antd';
import { useEffect, useRef, useState } from 'react';
import { servicesQuery } from '../../functions/services';
import type { MachineSummary } from '../../server/machines/listMachines';
import { isServer, type AppCount } from '../../shared';
import { notApplicableText, unknownText } from '../machines/machineText';
import { ServiceState } from './ServiceState';

/** Enough to see what a machine is for. The tab Services has all. */
const mostInList = 15;

function countText({ total, running, unknown }: AppCount) {
  if (total === 0) return 'None';
  if (running === null) return `${total}, cannot tell`;
  return `${running} of ${total} running${unknown > 0 ? `, ${unknown} unknown` : ''}`;
}

/**
 * How many apps a machine has. A click lists them, and only then are they asked for. The list is also made only then: one for each machine,
 * in the table and in the cards, took an eighth of the time of the whole dashboard.
 */
export function AppsText({ machine: { id, kind, name, apps } }: { machine: MachineSummary }) {
  const [isOpen, setIsOpen] = useState(false);
  const [wasOpened, setWasOpened] = useState(false);
  const buttonElement = useRef<HTMLButtonElement>(null);
  // The button is made again for the list, and would lose the focus. Only then, and not with `autoFocus`: a button that comes back later,
  // after a moment without apps, must not take the focus from somewhere else.
  useEffect(() => {
    if (wasOpened) buttonElement.current?.focus({ preventScroll: true });
  }, [wasOpened]);
  if (!isServer(kind)) return notApplicableText;
  if (!apps) return unknownText;
  if (apps.total === 0) return countText(apps);
  const open = () => {
    setWasOpened(true);
    setIsOpen(true);
  };
  const button = (
    <Button
      type="link"
      size="small"
      className="h-auto p-0 text-start whitespace-normal"
      aria-label={`${countText(apps)}. Show the apps of ${name ?? 'this machine'}`}
      ref={buttonElement}
      onClick={wasOpened ? undefined : open}
    >
      {countText(apps)}
    </Button>
  );
  return (
    <>
      {wasOpened ? (
        <Popover
          trigger="click"
          title="Apps"
          open={isOpen}
          onOpenChange={setIsOpen}
          content={isOpen && <QuickList machineId={id} />}
        >
          {button}
        </Popover>
      ) : (
        button
      )}
      {apps.seenAt && <div className="text-xs text-text-secondary">Seen {apps.seenAt}</div>}
    </>
  );
}

function QuickList({ machineId }: { machineId: string }) {
  const { data, error } = useQuery(servicesQuery(machineId));
  if (error) return <Alert type="error" showIcon title="Fleet cannot list the apps now" />;
  if (!data) return <Spin aria-label="Loading" />;
  const more = data.services.length - mostInList;
  return (
    <div className="max-w-80">
      <ul className="m-0 flex list-none flex-col gap-1 p-0" aria-label="Apps of this machine">
        {data.services.slice(0, mostInList).map((service) => (
          <li key={service.id} className="flex flex-wrap justify-between gap-x-4">
            <span className="break-all">{service.name}</span>
            <ServiceState service={service} />
          </li>
        ))}
      </ul>
      <Link className="mt-2 block" to="/machines/$machineId" params={{ machineId }} search={{ tab: 'services' }}>
        {more > 0 ? `Show all ${data.services.length}` : 'Show more about them'}
      </Link>
    </div>
  );
}
