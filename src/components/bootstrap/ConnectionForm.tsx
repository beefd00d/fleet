import {
  ProForm,
  ProFormDependency,
  ProFormDigit,
  ProFormRadio,
  ProFormSelect,
  ProFormText,
} from '@ant-design/pro-components';
import { App, Button, Form } from 'antd';
import { useEffect } from 'react';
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
import { AddressForm } from '../machines/AddressList';
import { PublicKey, type PublicKeys } from './PublicKey';
import { copyKeyCommand } from './setupCommands';

/** `copied_key` is Fleet's key too. Only the way in which it gets to the machine is another one. */
type WayIn = Login['method'] | 'copied_key';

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
const usualPorts: readonly unknown[] = [defaultSshPort, fleetSshPort];
const [passwordLoginSchema] = loginSchema.options;
const passwordRule = schemaRule(
  passwordLoginSchema.shape.password,
  'Enter the password',
  'This is too long, or has more than one line',
);
const triedStatuses: readonly MachineAccess['ways'][number]['status'][] = ['working', 'refused'];
/** An empty field means that sudo asks for nothing, or for the password of the login. */
const sudoPasswordRule = {
  validator: (rule: unknown, value: string | undefined) =>
    value ? passwordRule.validator(rule, value) : Promise.resolve(),
};

/**
 * Fleet's containers reach only the IPv4 address of the tailnet. It is outside the home network, and gets in there only through a home
 * gateway.
 */
export const canConnectTo = (
  { scope, family }: Pick<AddressRow, 'scope' | 'family'>,
  homeGateway: MachineAccess['homeGateway'],
) => scope === 'public' || (family === 'ipv4' && (scope === 'tailnet' || (scope === 'lan' && homeGateway !== null)));

interface ConnectionFormProps {
  machineId: string;
  addresses: AddressRow[];
  /** False for a kind of machine that must not have Tailscale SSH. */
  canUseTailscale: boolean;
  /** Where the form starts: one that has just joined the tailnet, or that was added after the last try. */
  chosenAddressId: string | null;
  /** Taken as soon as the list of the machine has it. What was typed stays, as far as it fits. */
  nextAddressId: string | null;
  onNextAddress: (addressId: string | null) => void;
  ways: MachineAccess['ways'];
  homeGateway: MachineAccess['homeGateway'];
  publicKeys: PublicKeys;
  isBusy: boolean;
  onDone: (answers: ConnectionAnswers) => Promise<void>;
  /** Opens the way in without SSH. */
  onNoSsh: () => void;
}

/** Asks how Fleet gets in the first time. Sends nothing by itself. */
export function ConnectionForm(props: ConnectionFormProps) {
  const { machineId, addresses, canUseTailscale, chosenAddressId, ways, publicKeys, isBusy, onDone, onNoSsh } = props;
  const { nextAddressId, onNextAddress, homeGateway } = props;
  const [form] = Form.useForm<FormValues>();
  const { message } = App.useApp();
  const chosenWay = Form.useWatch('way', form);
  const findAddress = (addressId: string | undefined) => addresses.find(({ id }) => id === addressId);
  const scopeOf = (host: string) => addresses.find(({ address }) => address === host)?.scope;
  const lastWay = ways.find(({ host }) => scopeOf(host));
  const chosen = findAddress(chosenAddressId ?? undefined);
  // A corrected address of the same kind keeps the port and user of the last try. On the tailnet both are others.
  const keepsLastWay = !chosen || (chosen.scope !== 'tailnet' && lastWay && scopeOf(lastWay.host) === chosen.scope);
  const known = keepsLastWay ? lastWay : undefined;
  const first =
    chosen ??
    addresses.find(({ address }) => address === known?.host) ??
    addresses[0];
  const offersTailscale = (address: AddressRow | undefined) => canUseTailscale && address?.scope === 'tailnet';
  /** Where Tailscale SSH takes port 22, the SSH server of a machine that Fleet set up has a port of its own. */
  const usualPortOf = (address: AddressRow | undefined, way: WayIn) =>
    offersTailscale(address) && way !== 'tailscale_ssh' ? fleetSshPort : defaultSshPort;
  const usualWayOf = (address: AddressRow | undefined): WayIn => {
    if (offersTailscale(address)) return 'tailscale_ssh';
    return address?.scope === 'tailnet' ? 'fleet_key' : 'password';
  };
  // Before a login was tried, the saved way is not one that the owner chose. Only Tailscale SSH is known from its port.
  const isChosen = known && (known.method === 'tailscale_ssh' || triedStatuses.includes(known.status));
  const firstOtherWay = first?.scope === 'tailnet' ? 'fleet_key' : 'password';
  const firstWay = isChosen ? known.method : known ? firstOtherWay : usualWayOf(first);
  const chosenAddress = findAddress(Form.useWatch('addressId', form)) ?? first;
  const isTailscale = (chosenWay ?? firstWay) === 'tailscale_ssh';

  const followChange = ({ addressId, way }: Partial<FormValues>, values: FormValues) => {
    if (!addressId && !way) return;
    const address = findAddress(values.addressId);
    // Between two addresses of the same kind, what the owner chose stays.
    const mustChangeWay =
      addressId &&
      address?.scope !== chosenAddress?.scope &&
      (offersTailscale(address) || values.way === 'tailscale_ssh');
    const nextWay = mustChangeWay ? usualWayOf(address) : values.way;
    form.setFieldValue('way', nextWay);
    if (nextWay === 'tailscale_ssh') form.setFieldValue('username', rootUsername);
    if (nextWay === 'tailscale_ssh' || usualPorts.includes(values.port)) {
      form.setFieldValue('port', usualPortOf(address, nextWay));
    }
  };
  useEffect(() => {
    if (!nextAddressId || !findAddress(nextAddressId)) return;
    form.setFieldValue('addressId', nextAddressId);
    followChange({ addressId: nextAddressId }, form.getFieldsValue());
    onNextAddress(null);
  });

  return (
    <ProForm<FormValues>
      form={form}
      name="connection"
      initialValues={{
        way: firstWay,
        keyType: 'ed25519',
        addressId: first?.id,
        port: known?.port ?? usualPortOf(first, firstWay),
        username: known?.username ?? rootUsername,
      }}
      onValuesChange={followChange}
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
        const logins: Record<Login['method'], Login> = {
          password: { method: 'password', password: password ?? '', sudoPassword: neededSudoPassword },
          fleet_key: { method: 'fleet_key', keyType, sudoPassword: neededSudoPassword },
          tailscale_ssh: { method: 'tailscale_ssh', sudoPassword: null },
        };
        await onDone({ connection, login: logins[way === 'copied_key' ? 'fleet_key' : way], address });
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
      <div className="mb-6">
        <AddressForm
          machineId={machineId}
          trigger={<Button>Use another address</Button>}
          onAdded={({ addressId, address, ...added }) => {
            if (canConnectTo(added, homeGateway)) onNextAddress(addressId);
            else {
              message.warning(
                `${address} is on the list of the machine now, but Fleet cannot reach it. Use ${homeGateway ? 'an IPv4 address of the home network' : 'a public address'} or the IPv4 address of Tailscale`,
              );
            }
          }}
        />
        {homeGateway && chosenAddress?.scope === 'lan' && (
          <p className="mt-2 mb-0">Fleet connects to this address through your home gateway {homeGateway.name}.</p>
        )}
      </div>
      <ProFormDigit
        name="port"
        label="SSH port"
        extra={`${defaultSshPort}, unless the provider says something else.${canUseTailscale ? ` Over Tailscale ${fleetSshPort} for a normal login, because ${defaultSshPort} belongs to Tailscale SSH there.` : ''}`}
        disabled={isTailscale}
        fieldProps={{ precision: 0, controls: false }}
        rules={[
          schemaRule(connectionSchema.shape.port, 'Enter a port from 1 to 65535'),
          ({ getFieldsValue }) => ({
            validator: (_, port: unknown) => {
              const { addressId, username, way } = getFieldsValue() as FormValues;
              const isTaken =
                offersTailscale(findAddress(addressId)) && username === rootUsername && way !== 'tailscale_ssh';
              return isTaken && port === defaultSshPort
                ? Promise.reject(new Error(`Port ${defaultSshPort} belongs to Tailscale SSH here. Choose that way to log in, or another port`))
                : Promise.resolve();
            },
          }),
        ]}
      />
      <ProFormText
        name="username"
        label="User"
        extra="Most providers use root. Some use ubuntu or debian."
        disabled={isTailscale}
        fieldProps={{ autoComplete: 'off', autoCapitalize: 'none', spellCheck: false }}
        rules={[schemaRule(connectionSchema.shape.username, 'Enter the name of a Linux user')]}
      />
      <ProFormRadio.Group
        name="way"
        label="How does this user log in?"
        fieldProps={{ name: 'way', className: 'flex flex-col gap-2' }}
        options={[
          ...(offersTailscale(chosenAddress)
            ? [{ value: 'tailscale_ssh', label: 'Through Tailscale SSH, without a password or a key' }]
            : []),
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
              {(way === 'fleet_key' || way === 'copied_key') && (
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
