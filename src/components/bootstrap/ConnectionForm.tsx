import {
  ProForm,
  ProFormDependency,
  ProFormDigit,
  ProFormRadio,
  ProFormSelect,
  ProFormText,
} from '@ant-design/pro-components';
import { Alert, Button } from 'antd';
import type { AddressRow } from '../../server/machines/readMachine';
import {
  addressScopeLabels,
  connectionSchema,
  defaultSshPort,
  loginSchema,
  type Connection,
  type Login,
  type MachineAccess,
} from '../../shared';
import { Command } from '../common/Command';
import { schemaRule } from '../common/schemaRule';
import { PublicKey } from './PublicKey';
import { copyKeyCommand } from './setupCommands';

/** `copied_key` is Fleet's key too. Only the way in which it gets to the machine is another one. */
type WayIn = 'password' | 'fleet_key' | 'copied_key';

export interface ConnectionAnswers {
  connection: Connection;
  /** Stays in the memory of this page until the setup starts. */
  login: Login;
  host: string;
}

interface FormValues extends Connection {
  way: WayIn;
  password?: string;
  sudoPassword?: string;
}

const rootUsername = 'root';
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
  access: MachineAccess;
  isBusy: boolean;
  onDone: (answers: ConnectionAnswers) => Promise<void>;
  /** Opens the way in without SSH. */
  onNoSsh: () => void;
}

/** Asks how Fleet gets in the first time. Sends nothing by itself. */
export function ConnectionForm({ addresses, access, isBusy, onDone, onNoSsh }: ConnectionFormProps) {
  const [known] = access.ways.filter(({ host }) => addresses.some(({ address }) => address === host));
  const hostOf = (addressId: string) => addresses.find(({ id }) => id === addressId)?.address;
  return (
    <ProForm<FormValues>
      name="connection"
      initialValues={{
        way: known && triedStatuses.includes(known.status) ? known.method : 'password',
        addressId: (addresses.find(({ address }) => address === known?.host) ?? addresses[0])?.id,
        port: known?.port ?? defaultSshPort,
        username: known?.username ?? rootUsername,
      }}
      submitter={{
        render: () => (
          <ProFormDependency name={['way']}>
            {({ way }: Partial<FormValues>) => (
              <Button type="primary" htmlType="submit" loading={isBusy} disabled={way !== 'password' && !access.publicKeys}>
                {way === 'copied_key' ? "I've run it" : 'Continue'}
              </Button>
            )}
          </ProFormDependency>
        ),
      }}
      onFinish={async ({ way, password, sudoPassword, ...connection }) => {
        const host = hostOf(connection.addressId);
        if (!host) return;
        // Root needs no sudo. A password typed before the user was changed must not be sent.
        const neededSudoPassword = (connection.username !== rootUsername && sudoPassword) || null;
        const login: Login =
          way === 'password'
            ? { method: 'password', password: password ?? '', sudoPassword: neededSudoPassword }
            : { method: 'fleet_key', sudoPassword: neededSudoPassword };
        await onDone({ connection, login, host });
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
        extra="22, unless the provider says something else."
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
      <ProFormDependency name={['way', 'username', 'addressId', 'port']}>
        {({ way, username, addressId, port }: Partial<FormValues>) => {
          const connection = connectionSchema.safeParse({ addressId, port, username });
          const host = connection.success ? hostOf(connection.data.addressId) : undefined;
          return (
            <>
              {way === 'password' && (
                <ProFormText.Password
                  name="password"
                  label="Password"
                  extra="Stays in this page until you start the setup. Fleet erases it when the setup ends."
                  fieldProps={{ autoComplete: 'new-password' }}
                  rules={[passwordRule]}
                />
              )}
              {way !== 'password' && !access.publicKeys && (
                <Alert className="mb-6" type="warning" showIcon title="Fleet has not made its key yet. Try again soon." />
              )}
              {way !== 'password' && access.publicKeys && <PublicKey keys={access.publicKeys} />}
              {way === 'copied_key' && access.publicKeys && (
                <>
                  <p className="mb-2">
                    Download the key, then run this once in the folder where you saved it. Fleet never sees your own key.
                  </p>
                  {connection.success && host ? (
                    <Command where="On your computer" text={copyKeyCommand({ ...connection.data, host })} />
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
                      : 'Only when sudo asks for one. Fleet erases it when the setup ends.'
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
