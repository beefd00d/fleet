import { ProDescriptions } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Button, Tag, Typography } from 'antd';
import { useState, type ReactNode } from 'react';
import { rolesQuery } from '../../functions/catalog';
import { CopyableAddress } from '../common/CopyableAddress';
import { LookupSourceLink } from '../locations/LookupSourceLink';
import type { MachinePage } from '../../server/machines/readMachine';
import {
  addressFamilyLabels,
  describeHosting,
  detailLabel,
  formatPrice,
  hasField,
  isRented,
  isServer,
  machineKindLabels,
  proxmoxPanelPort,
  trafficCountingLabels,
  virtualizationLabels,
  type DetailField,
} from '../../shared';
import { Markdown } from '../common/Markdown';
import { HomePorts, NetworkCheck } from './HomeNetwork';
import { PublicSsh } from '../ssh/PublicSsh';
import { ChangeHosting } from './ChangeHosting';
import { EditableDetail } from './EditableDetail';
import { ProxmoxStorage } from './ProxmoxStorage';
import { diskText, memoryText, threadsText, unknownText } from './machineText';

const monthsPerYear = 12;
const notDetectedText = 'Not detected yet';
const emptyText = '-';

interface Item {
  label: string;
  children: ReactNode;
  isHidden?: boolean;
}

const orUnknown = (value: string | number | null, unit = '') =>
  value === null ? unknownText : `${value}${unit && ` ${unit}`}`;

const yesOrNo = (value: boolean) => (value ? 'Yes' : 'No');

/** A field that the owner enters. One without it is detected, calculated or part of the identifier. */
const editable = (machine: MachinePage, field: DetailField, shown: ReactNode): Item & { field: DetailField } => ({
  field,
  label: detailLabel(field),
  children: (
    <EditableDetail machine={machine} field={field}>
      {shown}
    </EditableDetail>
  ),
});

/** What a machine that is not rented has only now and then. */
const rentalFields = [
  'providerName',
  'consoleUrl',
  'priceCents',
  'termMonths',
  'renewalDate',
  'trafficAllowanceTb',
] as const satisfies DetailField[];
type RentalField = (typeof rentalFields)[number];

/** For what is not rented, the fields about renting it are shown when they have a value or the owner asks for them. */
function useRentalFields({ hosting, details }: MachinePage, fieldsHere: readonly RentalField[]) {
  const [areShown, setAreShown] = useState(false);
  const machine = { kind: details.kind, hosting };
  const isHidden = (field: RentalField) =>
    !isRented(machine) && hasField(field, machine) && !areShown && details[field] === null;
  const button = fieldsHere.some(isHidden) && (
    <Button className="mb-4" onClick={() => setAreShown(true)}>
      Show the fields for a rented machine
    </Button>
  );
  return { isHidden, button };
}

/** Only the fields that mean something for this kind of machine at this place. */
const applicable = ({ hosting, details: { kind } }: MachinePage, items: (Item & { field?: DetailField })[]) =>
  items.filter(({ field }) => !field || hasField(field, { kind, hosting }));

function Details({ title, items }: { title: string; items: Item[] }) {
  return (
    <ProDescriptions
      title={title}
      // One item in each row, and CSS puts them beside each other. With antd's own columns an item moves to another row
      // when the screen is turned, and React then drops a field that is being edited.
      column={1}
      className="machine-details mb-4"
      dataSource={{}}
      columns={items.map(({ label, children, isHidden }) => ({
        title: label,
        key: label,
        render: () => children,
        className: isHidden ? 'empty-rental-detail' : undefined,
      }))}
    />
  );
}

/** The address the world reaches the machine at, one per family. The Addresses tab has the rest. */
const primaryPublicAddresses = ({ addresses }: Pick<MachinePage, 'addresses'>) =>
  addresses.filter(({ scope, isPrimary, status }) => scope === 'public' && isPrimary && status === 'active');

/** How many disks there are. Their own tab has the rest. */
function DiskCount({ machine: { id, storage } }: { machine: MachinePage }) {
  if (storage.disks === null) return unknownText;
  const count = storage.disks.length;
  return (
    <Link to="/machines/$machineId" params={{ machineId: id }} search={{ tab: 'disks' }}>
      {count === 1 ? '1 disk' : `${count} disks`}
    </Link>
  );
}

export function MachineOverview({ machine }: { machine: MachinePage }) {
  const { data: roles } = useSuspenseQuery(rolesQuery());
  const { details } = machine;
  const rental = useRentalFields(machine, ['providerName', 'consoleUrl']);
  const isDevice = details.kind === 'network_device';
  const mainRole = roles.find(({ id }) => id === machine.primaryRoleId);
  const additionalRoles = roles.filter(({ code }) => details.additionalRoleCodes.includes(code));
  return (
    <>
      <Details
        title="Inventory"
        items={applicable(machine, [
          editable(machine, 'purpose', details.purpose ?? emptyText),
          ...(isDevice && !mainRole
            ? []
            : [{ label: 'Role', children: mainRole ? <Tag color={mainRole.color}>{mainRole.name}</Tag> : emptyText }]),
          editable(
            machine,
            'additionalRoleCodes',
            additionalRoles.length === 0
              ? emptyText
              : additionalRoles.map(({ id, name, color }) => (
                  <Tag key={id} color={color}>
                    {name}
                  </Tag>
                )),
          ),
          { label: 'Location', children: machine.city ? `${machine.city}, ${machine.country ?? ''}` : unknownText },
          {
            label: 'Hosting',
            children: machine.locationId ? (
              <ChangeHosting machine={{ ...machine, locationId: machine.locationId }} />
            ) : (
              describeHosting({ kind: details.kind, hosting: machine.hosting })
            ),
          },
          editable(machine, 'kind', machineKindLabels[details.kind]),
          ...(isDevice ? [editable(machine, 'productName', orUnknown(details.productName))] : []),
          {
            ...editable(machine, 'providerName', details.providerName ?? unknownText),
            isHidden: rental.isHidden('providerName'),
          },
          editable(
            machine,
            'tags',
            details.tags.length === 0 ? emptyText : details.tags.map((tag) => <Tag key={tag}>{tag}</Tag>),
          ),
          editable(machine, 'alwaysOn', yesOrNo(details.alwaysOn)),
          editable(machine, 'isHomeGateway', yesOrNo(details.isHomeGateway)),
          editable(machine, 'acceptsNewServices', yesOrNo(details.acceptsNewServices)),
          editable(machine, 'placementNotes', details.placementNotes ?? emptyText),
          editable(machine, 'providerLabel', details.providerLabel ?? emptyText),
          {
            ...editable(
              machine,
              'consoleUrl',
              details.consoleUrl ? (
                <a href={details.consoleUrl} target="_blank" rel="noreferrer">
                  Open the console
                </a>
              ) : (
                emptyText
              ),
            ),
            isHidden: rental.isHidden('consoleUrl'),
          },
          // What can appear later stays below the fields, so that none of them moves while it is edited.
          ...(machine.detectedLocation
            ? [
                {
                  label: 'Detected from IP',
                  children: (
                    <>
                      {machine.detectedLocation} (<LookupSourceLink source={machine.detectedLocationSource} />)
                    </>
                  ),
                },
              ]
            : []),
          ...(machine.hostname ? [{ label: 'Full hostname', children: machine.hostname }] : []),
          ...primaryPublicAddresses(machine).map(({ address, family }) => ({
            label: `Public ${addressFamilyLabels[family]}`,
            children: <CopyableAddress address={address} />,
          })),
        ])}
      />
      {rental.button}
      {machine.proxmox && machine.tailnetName && (
        <p className="mb-4">
          Proxmox panel over Tailscale:{' '}
          <a href={`https://${machine.tailnetName}:${proxmoxPanelPort}`} target="_blank" rel="noreferrer">
            https://{machine.tailnetName}:{proxmoxPanelPort}
          </a>
        </p>
      )}
      {machine.sshCommand && (
        <p className="mb-4">
          Log in over Tailscale:{' '}
          <Typography.Text code copyable className="break-all">
            {machine.sshCommand}
          </Typography.Text>
        </p>
      )}
      <NetworkCheck machine={machine} />
      <HomePorts machine={machine} />
      <PublicSsh machine={machine} />
      {!isServer(details.kind) ? null : machine.specsSource === 'none' ? (
        <Details
          title="Hardware"
          items={[
            ...(machine.threads === null
              ? []
              : [
                  { label: 'CPU threads', children: threadsText(machine) },
                  { label: 'RAM', children: memoryText(machine) },
                  ...(machine.cpuModel ? [{ label: 'CPU', children: machine.cpuModel }] : []),
                  ...(machine.isTrueNas && machine.os ? [{ label: 'System', children: machine.os }] : []),
                  { label: 'Source', children: machine.isTrueNas && machine.os ? 'TrueNAS' : 'Pulse' },
                ]),
            { label: machine.threads === null ? 'CPU, RAM and disk' : 'Everything else', children: notDetectedText },
          ]}
        />
      ) : (
        <Details
          title="Hardware"
          items={[
            { label: 'CPU threads', children: threadsText(machine) },
            { label: 'CPU', children: orUnknown(machine.cpuModel) },
            { label: 'CPU speed', children: orUnknown(machine.cpuGhz, 'GHz') },
            { label: 'RAM', children: memoryText(machine) },
            { label: 'Disk space', children: diskText(machine) },
            { label: 'Disks', children: <DiskCount machine={machine} /> },
            { label: 'System', children: orUnknown(machine.os) },
            { label: 'Architecture', children: orUnknown(machine.arch) },
            { label: 'Kernel', children: orUnknown(machine.kernel) },
            ...(machine.proxmox ? [{ label: 'Proxmox VE', children: machine.proxmox.version }] : []),
            {
              label: 'Virtualization',
              children: machine.virtualization ? virtualizationLabels[machine.virtualization] : unknownText,
            },
            { label: 'Source', children: 'Detected on the machine' },
            { label: 'Last detected', children: orUnknown(machine.specsDetectedAt) },
          ]}
        />
      )}
      <section aria-label="Notes" className="mb-4">
        <h3 className="mt-0 mb-2 text-base font-semibold">{detailLabel('notes')}</h3>
        <EditableDetail machine={machine} field="notes">
          {details.notes ? <Markdown text={details.notes} /> : emptyText}
        </EditableDetail>
      </section>
      {machine.proxmox && <ProxmoxStorage proxmox={machine.proxmox} />}
    </>
  );
}

export function MachineCosts({ machine }: { machine: MachinePage }) {
  const { details } = machine;
  const { priceCents, termMonths } = details;
  const rental = useRentalFields(machine, ['priceCents', 'termMonths', 'renewalDate', 'trafficAllowanceTb']);
  const isPriceHidden = rental.isHidden('priceCents');
  const monthlyCents = priceCents === null || termMonths === null ? null : priceCents / termMonths;
  return (
    <>
      <Details
        title="Costs"
        items={[
          // The brand of a device is on the overview.
          ...(details.kind === 'network_device'
            ? []
            : [editable(machine, 'productName', orUnknown(details.productName))]),
          {
            ...editable(machine, 'priceCents', priceCents === null ? unknownText : formatPrice(priceCents)),
            isHidden: isPriceHidden,
          },
          {
            ...editable(machine, 'termMonths', orUnknown(termMonths, 'months')),
            isHidden: rental.isHidden('termMonths'),
          },
          {
            label: 'Per month',
            children: monthlyCents === null ? unknownText : formatPrice(monthlyCents),
            isHidden: isPriceHidden,
          },
          {
            label: 'Per year',
            children: monthlyCents === null ? unknownText : formatPrice(monthlyCents * monthsPerYear),
            isHidden: isPriceHidden,
          },
          {
            ...editable(machine, 'renewalDate', orUnknown(details.renewalDate)),
            isHidden: rental.isHidden('renewalDate'),
          },
        ]}
      />
      {isServer(details.kind) && (
        <Details
          title="Network"
          items={[
            editable(machine, 'networkGbps', orUnknown(details.networkGbps, 'Gbit/s')),
            editable(machine, 'trafficUnmetered', yesOrNo(details.trafficUnmetered)),
            {
              ...(details.trafficUnmetered
                ? { label: detailLabel('trafficAllowanceTb'), children: 'No limit' }
                : editable(machine, 'trafficAllowanceTb', orUnknown(details.trafficAllowanceTb, 'TB a month'))),
              isHidden: rental.isHidden('trafficAllowanceTb'),
            },
            editable(machine, 'trafficResetDay', orUnknown(details.trafficResetDay)),
            editable(machine, 'trafficCounting', trafficCountingLabels[details.trafficCounting]),
          ]}
        />
      )}
      {rental.button}
    </>
  );
}
