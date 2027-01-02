import {
  ProForm,
  ProFormDependency,
  ProFormRadio,
  ProFormSwitch,
  ProFormText,
  type ProFormInstance,
} from '@ant-design/pro-components';
import { Alert } from 'antd';
import { useRef } from 'react';
import { checkNewAddress } from '../../functions/machines';
import {
  addressSchema,
  detailLabel,
  findKindProblem,
  isServer,
  listKinds,
  machineDetailFields,
  type HostingKind,
  type KindToAdd,
  type MachineDetails,
} from '../../shared';
import { RolePicker } from '../roles/RolePicker';
import { DetailInput } from './DetailInput';
import { KindSelect } from './KindSelect';
import { useConfirmSameAddress } from './useConfirmSameAddress';

type OptionalAnswers = Partial<
  Pick<MachineDetails, 'providerName' | 'productName' | 'priceCents' | 'termMonths' | 'renewalDate' | 'notes'>
>;

/** What the first step asks. Which of the optional ones it asked follows from the kind and the place. */
export interface FirstAnswers extends OptionalAnswers {
  hosting: HostingKind;
  kind: KindToAdd;
  hasAddress?: boolean;
  /** Null when it is not ordered yet, or has no address that the owner could enter. */
  address: string | null;
  alwaysOn?: boolean;
  primaryRoleId?: string;
}

type FormValues = Omit<FirstAnswers, 'address'> & { address?: string };

/** Also used while the form does not know its values yet. */
const firstValues = { hosting: 'provider', kind: 'vps', hasAddress: true, alwaysOn: true } as const;

/** The address that this form asked for, and not one that was typed before another choice hid its field. */
const askedAddress = ({ hosting, kind, hasAddress, address }: FormValues) => {
  const isAsked = isServer(kind) ? hosting === 'home' || hasAddress : kind === 'network_device';
  return (isAsked && address?.trim()) || null;
};

export function NewMachineForm({ onDone }: { onDone: (answers: FirstAnswers) => void }) {
  const form = useRef<ProFormInstance<FormValues>>(undefined);
  const confirmSameAddress = useConfirmSameAddress();
  return (
    <ProForm<FormValues>
      formRef={form}
      name="new-machine"
      initialValues={firstValues}
      submitter={{ searchConfig: { submitText: 'Continue' }, resetButtonProps: false }}
      onValuesChange={({ hosting }: Partial<FormValues>) => {
        const kind = form.current?.getFieldValue('kind') as KindToAdd;
        if (hosting && findKindProblem({ hosting, kind }))
          form.current?.setFieldValue('kind', listKinds({ hosting })[0]);
      }}
      onFinish={async (values) => {
        const { hosting, kind } = values;
        const address = askedAddress(values);
        if (address) {
          // Now, and not only when everything else is filled in. A check that fails is repeated by the last step.
          const { problem } = await checkNewAddress({ data: { address, hosting, kind } }).catch(() => ({
            problem: null,
          }));
          if (problem) {
            form.current?.setFields([{ name: 'address', errors: [problem] }]);
            return false;
          }
          if (!(await confirmSameAddress(address, null))) return false;
        }
        onDone({ ...values, address });
        return true;
      }}
    >
      <ProFormRadio.Group
        name="hosting"
        label="Is it rented or at home?"
        fieldProps={{ name: 'hosting' }}
        options={[
          { value: 'provider', label: 'Rented, or somewhere else' },
          { value: 'home', label: 'At home' },
        ]}
      />
      <ProFormDependency name={['hosting']}>
        {({ hosting = firstValues.hosting }: Partial<FormValues>) => (
          <ProForm.Item
            name="kind"
            label="What is it?"
            extra="The type of machine. What runs on it, such as Proxmox or TrueNAS, is its role."
          >
            <KindSelect kinds={listKinds({ hosting })} />
          </ProForm.Item>
        )}
      </ProFormDependency>
      <ProFormDependency name={['hosting', 'kind', 'hasAddress']}>
        {({
          hosting = firstValues.hosting,
          kind = firstValues.kind,
          hasAddress = firstValues.hasAddress,
        }: Partial<FormValues>) => {
          if (kind === 'sftp') return <StorageFields hosting={hosting} />;
          if (kind === 'network_device') return <NetworkDeviceFields hosting={hosting} />;
          return hosting === 'home' ? <HomeServerFields /> : <RentedServerFields hasAddress={hasAddress} />;
        }}
      </ProFormDependency>
    </ProForm>
  );
}

function RentedServerFields({ hasAddress }: { hasAddress: boolean }) {
  return (
    <>
      <ProFormRadio.Group
        name="hasAddress"
        label="Do you already have the machine?"
        fieldProps={{ name: 'hasAddress' }}
        options={[
          { value: true, label: 'Yes, I have its IP address' },
          { value: false, label: 'I have not ordered it yet' },
        ]}
      />
      {hasAddress ? (
        <AddressField placeholder="192.0.2.10" extra="The public IPv4 or IPv6 address shown by the provider." />
      ) : (
        <Alert
          type="info"
          showIcon
          className="mb-6"
          title="Fleet reserves a name first, then shows what to enter on the provider's order form."
        />
      )}
      <RoleField />
    </>
  );
}

function HomeServerFields() {
  return (
    <>
      <Alert
        type="info"
        showIcon
        className="mb-6"
        title="Fleet runs outside your home. It reaches the first machine there over Tailscale, and the setup shows the command that joins it to your tailnet. Once that machine is your home gateway, Fleet reaches the others through it. None of them needs a public address. TrueNAS has its own setup on its page, which only gives Fleet and Pulse read access."
      />
      <AddressField
        placeholder="192.168.1.20"
        extra="Optional. Its address on your home network. Fleet connects to it through your home gateway, if there is one at this location."
        isOptional
      />
      <RoleField />
      <ProFormSwitch
        name="alwaysOn"
        label="Is it always on?"
        extra="Turn this off for a machine that you often switch off. A machine that is always on and on your tailnet can be made the home gateway on its page."
      />
    </>
  );
}

function NetworkDeviceFields({ hosting }: { hosting: HostingKind }) {
  return (
    <>
      <Alert
        type="info"
        showIcon
        className="mb-6"
        title="Fleet never changes or sets up a network device, because a mistake could cut off the whole network. It only checks whether the device responds."
      />
      <AddressField
        placeholder={hosting === 'home' ? '192.168.1.1' : '192.0.2.1'}
        extra={
          hosting === 'home'
            ? 'The address of the device on your home network. Fleet cannot reach it from outside your home.'
            : 'The address you use to open the device. It can be a private address, but Fleet cannot reach those.'
        }
      />
      <DetailField field="productName" extra="Brand and model." />
      <DetailField field="notes" extra="For example, where you keep a copy of its settings. Never its password." />
    </>
  );
}

function StorageFields({ hosting }: { hosting: HostingKind }) {
  return (
    <>
      <Alert
        type="info"
        showIcon
        className="mb-6"
        title="For a storage box or backup account that only gives you a login. Fleet keeps its details and costs, and checks it once you have entered its login on its Storage tab."
      />
      {hosting === 'provider' && (
        <>
          <DetailField field="providerName" />
          <DetailField field="priceCents" extra="In US dollars, for the whole term." />
          <DetailField field="termMonths" />
          <DetailField field="renewalDate" />
        </>
      )}
      <DetailField field="notes" extra="Never enter the password here." />
    </>
  );
}

function RoleField() {
  return (
    <ProForm.Item
      name="primaryRoleId"
      label="What is it for?"
      rules={[{ required: true, message: 'Choose what the machine is for' }]}
    >
      <RolePicker />
    </ProForm.Item>
  );
}

interface AddressFieldProps {
  placeholder: string;
  extra: string;
  isOptional?: boolean;
}

function AddressField({ placeholder, extra, isOptional = false }: AddressFieldProps) {
  return (
    <ProFormText
      name="address"
      label="IP address"
      placeholder={placeholder}
      extra={extra}
      fieldProps={{ autoComplete: 'off', inputMode: 'text' }}
      rules={[
        {
          validator: (_, value: string | undefined) => {
            const address = (value ?? '').trim();
            if (isOptional && address === '') return Promise.resolve();
            const { success, error } = addressSchema.safeParse(address);
            return success ? Promise.resolve() : Promise.reject(new Error(error.issues[0]?.message));
          },
        },
      ]}
    />
  );
}

interface DetailFieldProps {
  field: keyof OptionalAnswers;
  extra?: string;
}

/** An optional field with the same name, input and limits as on the page of the machine. */
function DetailField({ field, extra }: DetailFieldProps) {
  return (
    <ProForm.Item
      name={field}
      label={detailLabel(field)}
      extra={extra}
      rules={[
        {
          validator: (_, value: unknown) => {
            const { success, error } = machineDetailFields.shape[field].safeParse(value ?? null);
            return success ? Promise.resolve() : Promise.reject(new Error(error.issues[0]?.message));
          },
        },
      ]}
    >
      <DetailFieldInput field={field} />
    </ProForm.Item>
  );
}

interface DetailFieldInputProps extends Pick<DetailFieldProps, 'field'> {
  /** The form fills in the next three. */
  id?: string;
  value?: string | number | null;
  onChange?: (value: string | number | null) => void;
}

function DetailFieldInput({ field, id, value = null, onChange }: DetailFieldInputProps) {
  return (
    <DetailInput
      field={field}
      draft={{ [field]: value }}
      isReadOnly={false}
      onChange={(changes) => onChange?.(changes[field] ?? null)}
      inputProps={{ id, 'aria-label': detailLabel(field) }}
    />
  );
}
