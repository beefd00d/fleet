import { Alert, Checkbox, Form, Input, Radio } from 'antd';
import {
  refusedLoginMinutes,
  refusedLoginsBeforeWarning,
  type FleetKeyType,
  type Login,
  type MachineAccess,
} from '../../shared';
import { CopyableText } from '../common/CopyableText';

export interface LoginValues {
  way?: 'password' | FleetKeyType;
  password?: string;
  sudoPassword?: string;
  tryAnyway?: boolean;
}

const refusalWarning = "Another failed login could get Fleet's address banned. Many servers ban after 5.";

/** Asked before a login that has no form of its own. */
export const refusalQuestion = (refusedLogins: number) => ({
  title: `This machine refused ${refusedLogins} logins in the last ${refusedLoginMinutes} minutes`,
  content: refusalWarning,
  okText: 'Try anyway',
  cancelText: 'Cancel',
});

export const firstLoginValues: LoginValues = { way: 'ed25519' };

/** What the server functions expect, from what the form holds. */
export function readLogin({ way, password = '', sudoPassword }: LoginValues): Login {
  const shared = { sudoPassword: sudoPassword || null };
  return way === 'password' || way === undefined
    ? { method: 'password', password, ...shared }
    : { method: 'fleet_key', keyType: way, ...shared };
}

interface LoginFieldsProperties {
  publicKeys: MachineAccess['publicKeys'];
  refusedLogins: number;
}

/** How Fleet logs in for the first time. For the inside of a form. */
export function LoginFields({ publicKeys, refusedLogins }: LoginFieldsProperties) {
  const way = Form.useWatch<LoginValues['way']>('way');
  const keyType = way === 'rsa4096' ? 'rsa4096' : 'ed25519';
  return (
    <>
      <Form.Item name="way" label="How should Fleet log in?">
        <Radio.Group
          className="flex flex-col gap-2"
          options={[
            { value: 'ed25519', label: "With Fleet's key" },
            { value: 'rsa4096', label: "With Fleet's RSA key, for providers that accept no other type" },
            { value: 'password', label: 'With a password' },
          ]}
        />
      </Form.Item>
      {way === 'password' ? (
        <Form.Item
          name="password"
          label="Password"
          extra="Fleet uses it once, adds its own key to the machine and erases the password."
          rules={[{ required: true, message: 'Enter the password' }]}
        >
          <Input.Password autoComplete="off" />
        </Form.Item>
      ) : (
        publicKeys && (
          <Form.Item label="This key must already be on the machine">
            <CopyableText text={publicKeys[keyType]} />
          </Form.Item>
        )
      )}
      <Form.Item
        name="sudoPassword"
        label="Sudo password"
        extra={
          way === 'password'
            ? 'Only if it differs from the password above.'
            : 'Only for a user other than root, if sudo asks for a password.'
        }
      >
        <Input.Password autoComplete="off" />
      </Form.Item>
      {refusedLogins >= refusedLoginsBeforeWarning && (
        <>
          <Alert
            className="mb-4"
            type="warning"
            showIcon
            title={`This machine refused ${refusedLogins} logins in the last ${refusedLoginMinutes} minutes`}
            description={refusalWarning}
          />
          <Form.Item
            name="tryAnyway"
            valuePropName="checked"
            rules={[
              { validator: (_, value) => (value ? Promise.resolve() : Promise.reject(new Error('Confirm this'))) },
            ]}
          >
            <Checkbox>Try anyway</Checkbox>
          </Form.Item>
        </>
      )}
    </>
  );
}
