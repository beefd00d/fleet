import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Alert, Button, Card, Descriptions, Empty, Input, Select, Table, type TableColumnsType } from 'antd';
import { useState, type ReactNode } from 'react';
import { servicesQuery } from '../../functions/services';
import { formatBytes, type OwnContainers, type ShownService } from '../../shared';
import { CheckNowButton } from '../checks/CheckNowButton';
import { LinkedText } from '../common/LinkedText';
import { machineTitle, notApplicableText, unknownText } from '../machines/machineText';
import { useSearchText } from '../machines/useSearchText';
import {
  filterServices,
  listServiceOptions,
  serviceFilters,
  stateLabels,
  typeText,
  type ServiceSearch,
} from './serviceFilters';
import { ServiceState } from './ServiceState';

/** A page with every one of a thousand services would be slow. */
const servicesAtOnce = 50;
/** A name for which a browser can make no other link than one to a website. */
const plainHost = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i;

type Compare = (first: ShownService, second: ShownService) => number;
const byText =
  (read: (service: ShownService) => string | null): Compare =>
  (first, second) =>
    (read(first) ?? '').localeCompare(read(second) ?? '');
const byNumber =
  (read: (service: ShownService) => number | null): Compare =>
  (first, second) =>
    (read(first) ?? -1) - (read(second) ?? -1);

const machineColumn: TableColumnsType<ShownService>[number] = {
  title: 'Machine',
  key: 'machine',
  width: 140,
  sorter: byText(({ machineName }) => machineName),
  render: (_, service) => <MachineLink service={service} />,
};

const columns: TableColumnsType<ShownService> = [
  {
    title: 'Name',
    key: 'name',
    width: 200,
    sorter: byText(({ name }) => name),
    render: (_, service) => <Name service={service} />,
  },
  { title: 'Type', key: 'type', width: 120, sorter: byText(typeText), render: (_, service) => typeText(service) },
  {
    title: 'Project',
    key: 'project',
    width: 140,
    sorter: byText(({ project }) => project),
    render: (_, service) => projectText(service),
  },
  {
    title: 'State',
    key: 'state',
    width: 170,
    sorter: byText(({ state }) => stateLabels[state]),
    render: (_, service) => <ServiceState service={service} />,
  },
  {
    title: 'CPU',
    key: 'cpu',
    width: 100,
    sorter: byNumber(({ cpuPercent }) => cpuPercent),
    render: (_, service) => <Usage service={service} text={processorText(service)} />,
  },
  {
    title: 'RAM',
    key: 'ram',
    width: 110,
    sorter: byNumber(({ memoryBytes }) => memoryBytes),
    render: (_, service) => <Usage service={service} text={memoryText(service)} />,
  },
  { title: 'Domains', key: 'domains', width: 200, render: (_, { domains }) => <Domains domains={domains} /> },
  { title: 'Last deployment', key: 'deployment', width: 160, render: (_, service) => <Deployment service={service} /> },
];

interface ServicesViewProps {
  /** Null for all machines. */
  machineId: string | null;
  search: ServiceSearch;
  onSearch: (search: ServiceSearch) => void;
}

/** What runs on all machines or on one. A table on a computer and cards on a phone; the stylesheet shows one of them. */
export function ServicesView({ machineId, search, onSearch }: ServicesViewProps) {
  const { data } = useSuspenseQuery(servicesQuery(machineId));
  const { services, own, notes, canLook, isChecking } = data;
  const { text, setText } = useSearchText(search, onSearch);
  const found = filterServices(services, { ...search, text });
  const showAll = () => {
    setText('');
    onSearch({});
  };
  const nothing = (
    <Empty
      description={services.length === 0 ? 'Fleet does not know of any services here' : 'No services match this search'}
    >
      {services.length > 0 && <Button onClick={showAll}>Show all services</Button>}
    </Empty>
  );
  const shownColumns = machineId === null ? columns.toSpliced(1, 0, machineColumn) : columns;
  return (
    <div className="flex flex-col gap-4">
      {notes.map((note) => (
        <Alert key={note} type="info" showIcon title={<LinkedText text={note} />} />
      ))}
      {machineId !== null && canLook && (
        <div className="flex flex-wrap items-center gap-2">
          <CheckNowButton machineId={machineId} isChecking={isChecking} label="Check now" />
          <span className="text-text-secondary">
            Pulse does not show this machine&apos;s containers now. Fleet can check on the machine itself which of them
            run.
          </span>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Input.Search
          className="w-full md:w-64"
          placeholder="Search services"
          aria-label="Search services"
          allowClear
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
        {serviceFilters
          .filter(({ key }) => machineId === null || key !== 'machine')
          .map((filter) => (
            <Select
              key={filter.key}
              className="w-full md:w-44"
              mode="multiple"
              allowClear
              aria-label={filter.label}
              placeholder={filter.label}
              value={search[filter.key] ?? []}
              options={listServiceOptions(services, filter).map((value) => ({ value, label: value }))}
              onChange={(values) => onSearch({ ...search, [filter.key]: values.length === 0 ? undefined : values })}
            />
          ))}
      </div>
      <div className="hidden md:block">
        <Table<ShownService>
          rowKey="id"
          size="small"
          columns={shownColumns}
          dataSource={found}
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: servicesAtOnce, showSizeChanger: false, hideOnSinglePage: true }}
          locale={{ emptyText: nothing }}
        />
      </div>
      <div className="md:hidden">
        {found.length === 0 ? nothing : <ServiceCards services={found} hasMachine={machineId === null} />}
      </div>
      {own.map((one) => (
        <OwnLine key={one.machineId} own={one} hasMachine={machineId === null} />
      ))}
    </div>
  );
}

function ServiceCards({ services, hasMachine }: { services: ShownService[]; hasMachine: boolean }) {
  const [shown, setShown] = useState(servicesAtOnce);
  return (
    <>
      <ul className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Services">
        {services.slice(0, shown).map((service) => (
          <li key={service.id}>
            <Card size="small" title={<Name service={service} />} extra={typeText(service)}>
              <ServiceState service={service} />
              <Descriptions
                className="mt-2"
                size="small"
                layout="vertical"
                colon={false}
                column={2}
                items={[
                  ...(hasMachine
                    ? [{ key: 'machine', label: 'Machine', children: <MachineLink service={service} /> }]
                    : []),
                  { key: 'project', label: 'Project', children: projectText(service) },
                  { key: 'cpu', label: 'CPU', children: <Usage service={service} text={processorText(service)} /> },
                  { key: 'ram', label: 'RAM', children: <Usage service={service} text={memoryText(service)} /> },
                  { key: 'domains', label: 'Domains', children: <Domains domains={service.domains} /> },
                  { key: 'deployment', label: 'Last deployment', children: <Deployment service={service} /> },
                ]}
              />
            </Card>
          </li>
        ))}
      </ul>
      {services.length > shown && (
        <Button className="mt-3" block onClick={() => setShown(shown + servicesAtOnce)}>
          Show more ({services.length - shown} left)
        </Button>
      )}
    </>
  );
}

const MachineLink = ({ service: { machineId, machineName } }: { service: ShownService }) => (
  <Link to="/machines/$machineId" params={{ machineId }} search={{ tab: 'services' }}>
    {machineTitle({ name: machineName })}
  </Link>
);

const keeperNotes: Record<ShownService['keeper'], string | null> = {
  dokploy: null,
  truenas: null,
  nobody: 'Not managed by Dokploy',
  unknown: 'Fleet cannot tell whether Dokploy manages it',
};

function Name({ service: { name, link, keeper } }: { service: ShownService }) {
  const note = keeperNotes[keeper];
  return (
    <div className="max-w-80 font-normal break-all whitespace-normal">
      {link ? (
        <a href={link} target="_blank" rel="noreferrer">
          {name}
        </a>
      ) : (
        name
      )}
      {note && <div className="text-xs break-normal text-text-secondary">{note}</div>}
    </div>
  );
}

const projectText = ({ project, environment }: ShownService): ReactNode =>
  project === null ? (
    notApplicableText
  ) : (
    <div className="max-w-60 break-words whitespace-normal">
      {project}
      {environment && <div className="text-xs text-text-secondary">{environment}</div>}
    </div>
  );

type Used = Pick<ShownService, 'cpuPercent' | 'memoryBytes' | 'isUsageIncomplete'>;
const processorText = ({ cpuPercent }: Used) => (cpuPercent === null ? unknownText : `${cpuPercent.toFixed(1)}%`);
const memoryText = ({ memoryBytes }: Used) => (memoryBytes === null ? unknownText : formatBytes(memoryBytes));
const incompleteText = 'Not all containers';

function Usage({ service, text }: { service: ShownService; text: string }) {
  if (service.state === 'stopped') return notApplicableText;
  return (
    <>
      {text}
      {service.isUsageIncomplete && text !== unknownText && (
        <div className="text-xs text-text-secondary">{incompleteText}</div>
      )}
    </>
  );
}

function Domains({ domains }: { domains: string[] }) {
  if (domains.length === 0) return notApplicableText;
  return (
    <ul className="m-0 list-none p-0">
      {domains.map((host) => (
        <li key={host} className="max-w-60 break-all whitespace-normal">
          {plainHost.test(host) ? (
            // Without HTTPS, because Fleet does not know whether the app has it, and Traefik leads on to it when it does.
            <a href={`http://${host}`} target="_blank" rel="noreferrer">
              {host}
            </a>
          ) : (
            host
          )}
        </li>
      ))}
    </ul>
  );
}

function Deployment({ service: { deployStatus, deployedAt, keeper } }: { service: ShownService }) {
  if (!deployStatus) return notApplicableText;
  const source = keeper === 'truenas' ? 'TrueNAS' : 'Dokploy';
  return (
    <>
      {source} says {deployStatus}
      {deployedAt && <div className="text-xs text-text-secondary">Last success {deployedAt}</div>}
    </>
  );
}

function OwnLine({ own, hasMachine }: { own: OwnContainers; hasMachine: boolean }) {
  const { machineName, names, cpuPercent, memoryBytes, isUsageIncomplete } = own;
  const isKnown = cpuPercent !== null || memoryBytes !== null;
  return (
    <p className="m-0 text-text-secondary">
      {hasMachine && `${machineTitle({ name: machineName })}: `}
      the containers of Dokploy and Fleet themselves are not listed ({names.join(', ')}).
      {isKnown &&
        ` They use ${processorText(own)} CPU and ${memoryText(own)} RAM${isUsageIncomplete ? ', not counting containers that did not report it' : ''}.`}
    </p>
  );
}
