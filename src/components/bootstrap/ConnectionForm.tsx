import {
  ProForm,
  ProFormDependency,
  ProFormDigit,
  ProFormRadio,
  ProFormSelect,
  ProFormText,
} from '@ant-design/pro-components';
import { Button, Form } from 'antd';
import type { AddressRow } from '../../server/machines/readMachine';
import {
  addressScopeLabels,
  connectionSchema,
  defaultSshPort,
  fleetSshPort,
  loginSchema,
  type Connection,
  type FleetKeyType,
  type Login,
  type MachineAccess,
} from '../../shared';
import { Command } from '../common/Command';
import { schemaRule } from '../common/schemaRule';
import { PublicKey, type PublicKeys } from './PublicKey';
import { copyKeyCommand } from './setupCommands';

/** `copied_key` is Fleet's key too. Only the way in which it gets to the machine is another one. */
type WayIn = 'password' | 'fleet_key' | 'copied_key';

export interface ConnectionAnswers {
  connection: Connection;
  /** In the memory of this page only. Sent for the test of the login and for the setup. */
  login: Login;
  address: AddressRow;
}

interface FormValues extends Connection {
  way: WayIn;
  keyType: FleetKeyType;
  password?: string;
  sudoPassword?: string;
}

const rootUsername = 'root';
/** Fleet reaches no port 22 over the tailnet. See "Jobs" in `docs/architecture.md`. */
const usualPortOf = (address: AddressRow | undefined) =>
  address?.scope === 'tailnet' ? fleetSshPort : defaultSshPort;
const usualPorts: readonly unknown[] = [defaultSshPort, fleetSshPort];
const [passwordLoginSchema] = loginSchema.options;
const passwordRule = schemaRule(
  passwordLoginSchema.shape.password,
  'Enter the password',
  'This is too long, or has more than one line',
);
// Before a login was tried, the saved method is not one that the owner chose.
const triedStatuses: readonly MachineAccess['ways'][number]['status'][] = ['working', 'refused'];
/** An empty field means that sudo asks for no other password. */
const sudoPasswordRule = {
  validator: (rule: unknown, value: string | undefined) =>
    value ? passwordRule.validator(rule, value) : Promise.resolve(),
};

interface ConnectionFormProps {
  addresses: AddressRow[];
  /** Chosen on the screen before this one, for a machine that has just joined the tailnet. */
  chosenAddressId: string | null;
  ways: MachineAccess['ways'];
  publicKeys: PublicKeys;
  isBusy: boolean;
  onDone: (answers: ConnectionAnswers) => Promise<void>;
  /** Opens the way in without SSH. */
  onNoSsh: () => void;
}

/** Asks how Fleet gets in the first time. Sends nothing by itself. */
export function ConnectionForm(props: ConnectionFormProps) {
  const { addresses, chosenAddressId, ways, publicKeys, isBusy, onDone, onNoSsh } = props;
  const [form] = Form.useForm<FormValues>();
  const chosenWay = Form.useWatch('way', form);
  const findAddress = (addressId: string | undefined) => addresses.find(({ id }) => id === addressId);
  const known = chosenAddressId
    ? undefined
    : ways.find(({ host }) => addresses.some(({ address }) => address === host));
  const first =
    findAddress(chosenAddressId ?? undefined) ??
    addresses.find(({ address }) => address === known?.host) ??
    addresses[0];
  const knownMethod = known && triedStatuses.includes(known.status) ? known.method : 'password';
  return (
    <ProForm<FormValues>
      form={form}
      name="connection"
      initialValues={{
        // The screen before this one has the command that adds the key.
        way: chosenAddressId ? 'fleet_key' : knownMethod,
        keyType: 'ed25519',
        addressId: first?.id,
        port: known?.port ?? usualPortOf(first),
        username: known?.username ?? rootUsername,
      }}
      onValuesChange={({ addressId }: Partial<FormValues>) => {
        if (addressId && usualPorts.includes(form.getFieldValue('port'))) {
          form.setFieldValue('port', usualPortOf(findAddress(addressId)));
        }
      }}
      submitter={{
        render: () => (
          // Not `loading`: Ant Design never removes its icon when that ends within its animation, or while the form is hidden.
          <Button type="primary" htmlType="submit" disabled={isBusy}>
            {chosenWay === 'copied_key' ? "I've run it" : 'Continue'}
          </Button>
        ),
      }}
      onFinish={async ({ way, keyType = 'ed25519', password, sudoPassword, ...connection }) => {
        const address = findAddress(connection.addressId);
        if (!address) return;
        // Root needs no sudo. A password typed before the user was changed must not be sent.
        const neededSudoPassword = (connection.username !== rootUsername && sudoPassword) || null;
        const login: Login =
          way === 'password'
            ? { method: 'password', password: password ?? '', sudoPassword: neededSudoPassword }
            : { method: 'fleet_key', keyType, sudoPassword: neededSudoPassword };
        await onDone({ connection, login, address });
      }}
    >
      <ProFormSelect
        name="addressId"
        label="Address"
        allowClear={false}
        rules={[{ required: true, message: 'Choose an address' }]}
        options={addresses.map(({ id, address, scope }) => ({
          value: id,
          label: `${address} (${addressScopeLabels[scope]})`,
        }))}
      />
      <ProFormDigit
        name="port"
        label="SSH port"
        extra={`${defaultSshPort}, unless the provider says something else. Over Tailscale ${fleetSshPort}, because Fleet cannot use ${defaultSshPort} there.`}
        fieldProps={{ precision: 0, controls: false }}
        rules={[schemaRule(connectionSchema.shape.port, 'Enter a port from 1 to 65535')]}
      />
      <ProFormText
        name="username"
        label="User"
        extra="Most providers use root. Some use ubuntu or debian."
        fieldProps={{ autoComplete: 'off', autoCapitalize: 'none', spellCheck: false }}
        rules={[schemaRule(connectionSchema.shape.username, 'Enter the name of a Linux user')]}
      />
      <ProFormRadio.Group
        name="way"
        label="How does this user log in?"
        fieldProps={{ name: 'way', className: 'flex flex-col gap-2' }}
        options={[
          { value: 'password', label: 'With a password' },
          { value: 'fleet_key', label: "With Fleet's key, which the machine already has or I add at the provider" },
          { value: 'copied_key', label: 'With my own SSH key. I can log in from my computer' },
        ]}
      />
      <ProFormDependency name={['way', 'keyType', 'username', 'addressId', 'port']}>
        {({ way, keyType = 'ed25519', username, addressId, port }: Partial<FormValues>) => {
          const connection = connectionSchema.safeParse({ addressId, port, username });
          const host = connection.success ? findAddress(connection.data.addressId)?.address : undefined;
          return (
            <>
              {way === 'password' && (
                <ProFormText.Password
                  name="password"
                  label="Password"
                  extra="Sent after you have seen the fingerprint, to test the login and for the setup. Fleet erases it after each."
                  fieldProps={{ autoComplete: 'new-password' }}
                  rules={[passwordRule]}
                />
              )}
              {way !== 'password' && (
                <Form.Item name="keyType" noStyle>
                  <PublicKey keys={publicKeys} />
                </Form.Item>
              )}
              {way === 'copied_key' && (
                <>
                  <p className="mb-2">
                    Download the key, then run this once in the folder where you saved it. Fleet never sees your own key.
                  </p>
                  {connection.success && host ? (
                    <Command where="On your computer" text={copyKeyCommand({ ...connection.data, host }, keyType)} />
                  ) : (
                    <p>The command appears when the address, the port and the user are filled in.</p>
                  )}
                </>
              )}
              {username !== rootUsername && (
                <ProFormText.Password
                  name="sudoPassword"
                  label="Password for sudo"
                  extra={
                    way === 'password'
                      ? 'Only when it is not the same as the password above.'
                      : 'Only when sudo asks for one. Fleet erases it after the test and after the setup.'
                  }
                  fieldProps={{ autoComplete: 'new-password' }}
                  rules={[sudoPasswordRule]}
                />
              )}
            </>
          );
        }}
      </ProFormDependency>
      <div className="mb-4">
        <Button type="link" className="px-0" onClick={onNoSsh}>
          SSH does not work on this machine
        </Button>
      </div>
    </ProForm>
  );
}
