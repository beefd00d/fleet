import { ModalForm, ProFormText } from '@ant-design/pro-components';
import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Empty, Popconfirm, Tag } from 'antd';
import type { ReactElement } from 'react';
import { addMachineAddress, chooseMainAddress, removeMachineAddress, saveAddressLabel } from '../../functions/machines';
import { suggestLocationForAddress } from '../../functions/locations';
import type { AddressRow, MachinePage } from '../../server/machines/readMachine';
import { addressFamilyLabels, addressScopeLabels, addressSchema, addressScopes, type AddedAddress } from '../../shared';
import { CopyableAddress } from '../common/CopyableAddress';
import { TimedValue } from '../common/TimedValue';
import { useChange } from '../common/useChange';
import { OutdatedRecords } from '../domains/OutdatedRecords';
import { LookupSourceLink } from '../locations/LookupSourceLink';
import { useConfirmSameAddress } from './useConfirmSameAddress';

/** All addresses of a machine, by how they are reached. Lists instead of a table, so that they also fit on a phone. */
export function AddressList({ machine }: { machine: MachinePage }) {
  return (
    <>
      <div className="mb-4 empty:hidden">
        <OutdatedRecords isShown={(record) => record.machineId === machine.id} />
      </div>
      {machine.addresses.length === 0 ? (
        <Empty description="No addresses yet" />
      ) : (
        addressScopes
          .map((scope) => ({ scope, addresses: machine.addresses.filter((address) => address.scope === scope) }))
          .filter(({ addresses }) => addresses.length > 0)
          .map(({ scope, addresses }) => (
            <section key={scope} aria-label={`${addressScopeLabels[scope]} addresses`} className="mb-4">
              <h3 className="mt-0 mb-2 text-base font-semibold">{addressScopeLabels[scope]}</h3>
              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {addresses.map((address) => (
                  <AddressItem key={address.id} address={address} />
                ))}
              </ul>
            </section>
          ))
      )}
      {machine.namesBehindOthers.length > 0 && (
        <p className="wrap-anywhere">
          Names of services on this machine that visitors reach through another machine:{' '}
          {machine.namesBehindOthers.join(', ')}
        </p>
      )}
      {machine.lifecycle !== 'awaiting_ip' && (
        <AddressForm machineId={machine.id} trigger={<Button>Add an address</Button>} />
      )}
    </>
  );
}

function AddressItem({ address }: { address: AddressRow }) {
  const change = useChange();
  const kind = `${addressScopeLabels[address.scope]} ${addressFamilyLabels[address.family]}`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3">
      <div>
        <CopyableAddress address={address.address} />
        <div className="mt-1 flex flex-wrap gap-1">
          <Tag>{addressFamilyLabels[address.family]}</Tag>
          {address.isPrimary && <Tag color="blue">Primary</Tag>}
          {address.status === 'missing' && <Tag color="warning">No longer on the machine</Tag>}
          {address.label && <Tag color="green">{address.label}</Tag>}
        </div>
        <div className="mt-1 text-text-secondary">
          <AddressNotes address={address} />
        </div>
      </div>
      <div className="flex flex-wrap gap-1">
        <ModalForm<{ label?: string }>
          name={`label-${address.id}`}
          title={`Label of ${address.address}`}
          trigger={<Button size="small">Label</Button>}
          width={420}
          initialValues={{ label: address.label ?? undefined }}
          modalProps={{ destroyOnHidden: true }}
          submitter={{ searchConfig: { submitText: 'Save label', resetText: 'Cancel' } }}
          onFinish={async ({ label }) =>
            Boolean(
              await change(
                () => saveAddressLabel({ data: { addressId: address.id, label: label ?? null } }),
                'Label saved',
              ),
            )
          }
        >
          <ProFormText name="label" label="Label" placeholder="Mail" fieldProps={{ maxLength: 60 }} />
        </ModalForm>
        {!address.isPrimary && address.status === 'active' && (
          <Popconfirm
            title={`Make ${address.address} the primary ${kind} address?`}
            description={
              address.scope === 'lan' && address.family === 'ipv4'
                ? 'The current primary address stays on the list. Fleet derives the home network of the machine from its primary address. SSH stays open from that network when you close public SSH.'
                : 'The current primary address stays on the list.'
            }
            okText="Make primary"
            onConfirm={() => void change(() => chooseMainAddress({ data: { addressId: address.id } }), 'Saved')}
          >
            <Button size="small">Make primary</Button>
          </Popconfirm>
        )}
        {address.source === 'entered' && (
          <Popconfirm
            title={`Remove ${address.address}?`}
            description="This removes it only from Fleet. Nothing changes on the machine."
            okText="Remove"
            onConfirm={() => void change(() => removeMachineAddress({ data: { addressId: address.id } }), 'Removed')}
          >
            <Button size="small">Remove</Button>
          </Popconfirm>
        )}
      </div>
    </li>
  );
}

function AddressNotes({ address }: { address: AddressRow }) {
  const {
    label,
    place,
    networkInterface,
    range,
    reverseNames,
    reverseLookedUpAt,
    lookup,
    source,
    status,
    lastSeenAt,
    names,
  } = address;
  return (
    <>
      {/* The owner's label takes the place of what Fleet concludes. */}
      {label ? (
        networkInterface && <div>On {networkInterface}</div>
      ) : (
        <>
          {place.text && <div>{place.text}</div>}
          {place.reason && <div>Reason: {place.reason}</div>}
        </>
      )}
      {range && <div>In the range {range}</div>}
      {address.scope === 'public' && (
        <div className="wrap-anywhere">
          rDNS:{' '}
          {reverseNames === null ? (
            'unknown'
          ) : (
            <TimedValue timeText={`Last looked up ${reverseLookedUpAt ?? ''}`}>
              {reverseNames.join(', ') || 'none'}
            </TimedValue>
          )}
        </div>
      )}
      {lookup?.network && (
        <div className="wrap-anywhere">
          Network: <TimedValue timeText={`Looked up ${lookup.lookedUpAt}`}>{lookup.network}</TimedValue> (
          <LookupSourceLink source={lookup.source} />)
        </div>
      )}
      {lookup?.hosting && (
        <div className="wrap-anywhere">
          Hosting: <TimedValue timeText={`Looked up ${lookup.lookedUpAt}`}>{lookup.hosting}</TimedValue> (
          <LookupSourceLink source={lookup.source} />)
        </div>
      )}
      {names.length > 0 && <div className="wrap-anywhere">DNS names: {names.join(', ')}</div>}
      {source === 'entered' && <div>Added by you</div>}
      {status === 'missing' && lastSeenAt && <div>Last seen on the machine {lastSeenAt}</div>}
    </>
  );
}

interface AddressFormProps {
  machineId: string;
  trigger: ReactElement;
  /** Set for an order, whose place was chosen before it had an address. */
  expectedPlace?: { id: string; city: string };
  onAdded?: (added: AddedAddress & { address: string }) => void;
}

export function AddressForm({ machineId, trigger, expectedPlace, onAdded }: AddressFormProps) {
  const change = useChange();
  const queryClient = useQueryClient();
  const { modal } = App.useApp();
  const confirmSameAddress = useConfirmSameAddress();

  /** The place that was chosen stays, whatever the lookup says. The owner only learns that they differ. */
  const compareLocation = async (address: string) => {
    if (!expectedPlace) return;
    const suggestion = await queryClient
      .query({
        queryKey: ['locations', 'suggestion', address, expectedPlace.id],
        queryFn: () => suggestLocationForAddress({ data: { address, chosenLocationId: expectedPlace.id } }),
      })
      .catch(() => null);
    if (suggestion?.disagreement) {
      modal.warning({
        title: suggestion.disagreement,
        content: 'Your choice is kept. Lookups are often wrong, but check the location with your provider.',
      });
    }
  };

  return (
    <ModalForm<{ address: string; label?: string }>
      name="new-address"
      title="Add an address"
      trigger={trigger}
      width={420}
      modalProps={{ destroyOnHidden: true }}
      submitter={{ searchConfig: { submitText: 'Add', resetText: 'Cancel' } }}
      onFinish={async ({ address, label }) => {
        const data = { machineId, address: address.trim(), label: label ?? null };
        if (!(await confirmSameAddress(data.address, machineId))) return false;
        const result = await change(() => addMachineAddress({ data }), 'Address added');
        if (result) {
          onAdded?.({ ...result, address: data.address });
          await compareLocation(data.address);
        }
        return Boolean(result);
      }}
    >
      <ProFormText
        name="address"
        label="IP address"
        placeholder="192.0.2.10"
        fieldProps={{ autoComplete: 'off' }}
        rules={[
          {
            validator: (_, address: string | undefined) => {
              const { success, error } = addressSchema.safeParse((address ?? '').trim());
              return success ? Promise.resolve() : Promise.reject(new Error(error.issues[0]?.message));
            },
          },
        ]}
      />
      <ProFormText name="label" label="Label" placeholder="Optional, such as Mail" fieldProps={{ maxLength: 60 }} />
    </ModalForm>
  );
}
