import { ModalForm, ProFormText } from '@ant-design/pro-components';
import { useQueryClient } from '@tanstack/react-query';
import { App, Button, Empty, Popconfirm, Tag, Typography } from 'antd';
import type { ReactElement } from 'react';
import { addMachineAddress, chooseMainAddress, removeMachineAddress, saveAddressLabel } from '../../functions/machines';
import { suggestLocationForAddress } from '../../functions/namingContract';
import type { AddressRow, MachinePage } from '../../server/machines/readMachine';
import { addressScopeLabels, addressSchema } from '../../shared';
import { useChange } from '../common/useChange';

const familyLabels: Record<AddressRow['family'], string> = { ipv4: 'IPv4', ipv6: 'IPv6' };

/** All addresses of a machine. A list instead of a table, so that it also fits on a phone. */
export function AddressList({ machine }: { machine: MachinePage }) {
  return (
    <>
      {machine.addresses.length === 0 ? (
        <Empty description="No addresses yet" />
      ) : (
        <ul className="m-0 mb-4 flex list-none flex-col gap-2 p-0" aria-label="Addresses">
          {machine.addresses.map((address) => (
            <AddressItem key={address.id} address={address} />
          ))}
        </ul>
      )}
      {machine.lifecycle !== 'awaiting_ip' && (
        <AddressForm machineId={machine.id} trigger={<Button>Add an address</Button>} />
      )}
    </>
  );
}

function AddressItem({ address }: { address: AddressRow }) {
  const change = useChange();
  const kind = `${addressScopeLabels[address.scope]} ${familyLabels[address.family]}`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3">
      <div>
        <Typography.Text copyable className="font-mono break-all">
          {address.address}
        </Typography.Text>
        <div className="mt-1 flex flex-wrap gap-1">
          <Tag>{kind}</Tag>
          {address.isPrimary && <Tag color="blue">Primary</Tag>}
          {address.status === 'missing' && <Tag color="warning">No longer on the machine</Tag>}
          {address.label && <Tag>{address.label}</Tag>}
          <span className="text-text-secondary">{address.source === 'entered' ? 'Entered by you' : 'Detected'}</span>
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
            description="The one that is primary now stays on the list."
            okText="Make primary"
            onConfirm={() => void change(() => chooseMainAddress({ data: { addressId: address.id } }), 'Saved')}
          >
            <Button size="small">Make primary</Button>
          </Popconfirm>
        )}
        {address.source === 'entered' && (
          <Popconfirm
            title={`Remove ${address.address}?`}
            description="Only from Fleet. Nothing changes on the machine."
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

interface AddressFormProps {
  machineId: string;
  trigger: ReactElement;
  /** Set for an order, whose place was chosen before it had an address. */
  expectedPlace?: { id: string; city: string };
}

export function AddressForm({ machineId, trigger, expectedPlace }: AddressFormProps) {
  const change = useChange();
  const queryClient = useQueryClient();
  const { modal } = App.useApp();

  /** The place that was chosen stays, whatever the lookup says. The owner only learns that they differ. */
  const compareLocation = async (address: string) => {
    if (!expectedPlace) return;
    const suggestion = await queryClient
      .query({
        queryKey: ['locations', 'suggestion', address],
        queryFn: () => suggestLocationForAddress({ data: { address } }),
      })
      .catch(() => null);
    if (suggestion?.location && suggestion.location.id !== expectedPlace.id) {
      modal.warning({
        title: `The lookup says ${suggestion.detected ?? suggestion.location.city}, and you chose ${expectedPlace.city}`,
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
        const result = await change(() => addMachineAddress({ data }), 'Address added');
        if (result) await compareLocation(data.address);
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
