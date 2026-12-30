import { ProDescriptions } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Tag, Typography } from 'antd';
import type { ReactNode } from 'react';
import { rolesQuery } from '../../functions/catalog';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  addressFamilyLabels,
  detailLabel,
  formatDisk,
  formatPrice,
  machineKindLabels,
  trafficCountingLabels,
  virtualizationLabels,
} from '../../shared';
import { Markdown } from '../common/Markdown';
import { diskText, machineTitle, memoryText, threadsText, unknownText } from './machineText';

const columns = { xs: 1, sm: 2, lg: 3 };
const monthsPerYear = 12;
const notDetectedText = 'Not detected yet';

interface Item {
  label: string;
  children: ReactNode;
}

const orUnknown = (value: string | number | null, unit = '') =>
  value === null ? unknownText : `${value}${unit && ` ${unit}`}`;

function Details({ title, items }: { title: string; items: Item[] }) {
  return (
    <ProDescriptions
      title={title}
      column={columns}
      className="mb-4"
      dataSource={{}}
      columns={items.map(({ label, children }) => ({ title: label, key: label, render: () => children }))}
    />
  );
}

/** The address the world reaches the machine at, one per family. The Addresses tab has the rest. */
const primaryPublicAddresses = ({ addresses }: Pick<MachinePage, 'addresses'>) =>
  addresses.filter(({ scope, isPrimary, status }) => scope === 'public' && isPrimary && status === 'active');

function DiskList({ disks }: Pick<MachinePage, 'disks'>) {
  if (disks === null) return unknownText;
  if (disks.length === 0) return '-';
  return (
    <ul className="m-0 list-none p-0" aria-label="Disks">
      {disks.map((disk) => (
        <li key={disk.device}>
          {formatDisk(disk)}
          {disk.mounts.length > 0 && <span className="text-text-secondary"> on {disk.mounts.join(', ')}</span>}
        </li>
      ))}
    </ul>
  );
}

export function MachineOverview({ machine }: { machine: MachinePage }) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { details } = machine;
  const shownRoles = roles.filter(
    ({ id, code }) => id === machine.primaryRoleId || details.additionalRoleCodes.includes(code),
  );
  return (
    <>
      <Details
        title="Inventory"
        items={[
          { label: 'Purpose', children: details.purpose ?? '-' },
          {
            label: 'Roles',
            children:
              shownRoles.length === 0
                ? '-'
                : shownRoles.map(({ id, name, color }) => (
                    <Tag key={id} color={color}>
                      {name}
                    </Tag>
                  )),
          },
          { label: 'Location', children: machine.city ? `${machine.city}, ${machine.country ?? ''}` : unknownText },
          ...(machine.detectedLocation ? [{ label: 'Detected from IP', children: machine.detectedLocation }] : []),
          { label: 'Kind', children: machineKindLabels[details.kind] },
          { label: 'Provider', children: details.providerName ?? unknownText },
          ...(machine.hostname ? [{ label: 'Full hostname', children: machine.hostname }] : []),
          {
            label: 'Tags',
            children: details.tags.length === 0 ? '-' : details.tags.map((tag) => <Tag key={tag}>{tag}</Tag>),
          },
          { label: detailLabel('alwaysOn'), children: details.alwaysOn ? 'Yes' : 'No' },
          { label: detailLabel('acceptsNewServices'), children: details.acceptsNewServices ? 'Yes' : 'No' },
          ...(details.placementNotes
            ? [{ label: detailLabel('placementNotes'), children: details.placementNotes }]
            : []),
          ...(details.providerLabel ? [{ label: detailLabel('providerLabel'), children: details.providerLabel }] : []),
          ...(details.consoleUrl
            ? [
                {
                  label: detailLabel('consoleUrl'),
                  children: (
                    <a href={details.consoleUrl} target="_blank" rel="noreferrer">
                      Open the console
                    </a>
                  ),
                },
              ]
            : []),
          ...primaryPublicAddresses(machine).map(({ address, family }) => ({
            label: `Public ${addressFamilyLabels[family]}`,
            children: (
              <Typography.Text copyable className="font-mono break-all">
                {address}
              </Typography.Text>
            ),
          })),
          ...(machine.parentId && machine.parentName
            ? [
                {
                  label: 'Runs on',
                  children: (
                    <Link to="/machines/$machineId" params={{ machineId: machine.parentId }}>
                      {machine.parentName}
                    </Link>
                  ),
                },
              ]
            : []),
        ]}
      />
      {machine.sshCommand && (
        <p className="mb-4">
          Log in over Tailscale:{' '}
          <Typography.Text code copyable className="break-all">
            {machine.sshCommand}
          </Typography.Text>
        </p>
      )}
      {machine.specsSource === 'none' ? (
        <Details title="Hardware" items={[{ label: 'CPU, RAM and disk', children: notDetectedText }]} />
      ) : (
        <Details
          title="Hardware"
          items={[
            { label: 'CPU threads', children: threadsText(machine) },
            { label: 'CPU', children: orUnknown(machine.cpuModel) },
            { label: 'CPU speed', children: orUnknown(machine.cpuGhz, 'GHz') },
            { label: 'RAM', children: memoryText(machine) },
            { label: 'Disk space', children: diskText(machine) },
            { label: 'Disks', children: <DiskList disks={machine.disks} /> },
            { label: 'System', children: orUnknown(machine.os) },
            { label: 'Architecture', children: orUnknown(machine.arch) },
            { label: 'Kernel', children: orUnknown(machine.kernel) },
            {
              label: 'Virtualization',
              children: machine.virtualization ? virtualizationLabels[machine.virtualization] : unknownText,
            },
            { label: 'Source', children: 'Detected on the machine' },
            { label: 'Last detected', children: orUnknown(machine.specsDetectedAt) },
          ]}
        />
      )}
      {details.notes && (
        <section aria-label="Notes">
          <h3 className="mt-0 mb-2 text-base font-semibold">Notes</h3>
          <Markdown text={details.notes} />
        </section>
      )}
      {machine.children.length > 0 && (
        <section aria-label="Machines inside">
          <h3 className="mt-0 mb-2 text-base font-semibold">Machines inside</h3>
          <ul>
            {machine.children.map((child) => (
              <li key={child.id}>
                <Link to="/machines/$machineId" params={{ machineId: child.id }}>
                  {machineTitle(child)}
                </Link>{' '}
                {child.identifier}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

export function MachineCosts({ machine: { details } }: { machine: MachinePage }) {
  const { priceCents, termMonths } = details;
  const monthlyCents = priceCents === null || termMonths === null ? null : priceCents / termMonths;
  return (
    <>
      <Details
        title="Costs"
        items={[
          { label: detailLabel('productName'), children: orUnknown(details.productName) },
          { label: detailLabel('priceCents'), children: priceCents === null ? unknownText : formatPrice(priceCents) },
          { label: detailLabel('termMonths'), children: orUnknown(termMonths, 'months') },
          { label: 'Per month', children: monthlyCents === null ? unknownText : formatPrice(monthlyCents) },
          {
            label: 'Per year',
            children: monthlyCents === null ? unknownText : formatPrice(monthlyCents * monthsPerYear),
          },
          { label: detailLabel('renewalDate'), children: orUnknown(details.renewalDate) },
        ]}
      />
      <Details
        title="Network"
        items={[
          { label: detailLabel('networkGbps'), children: orUnknown(details.networkGbps, 'Gbit/s') },
          {
            label: detailLabel('trafficAllowanceTb'),
            children: details.trafficUnmetered ? 'Unmetered' : orUnknown(details.trafficAllowanceTb, 'TB a month'),
          },
          { label: detailLabel('trafficResetDay'), children: orUnknown(details.trafficResetDay) },
          { label: detailLabel('trafficCounting'), children: trafficCountingLabels[details.trafficCounting] },
        ]}
      />
    </>
  );
}
