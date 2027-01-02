import { Alert, Button, Collapse, Form, Input, InputNumber, Popconfirm, Radio, Space, Typography } from 'antd';
import { useState } from 'react';
import { removeAccessToSftp, saveAccessToSftp } from '../../functions/sftp';
import type { SftpPage, SftpStorage } from '../../server/sftp/describeSftp';
import { sftpFieldSchemas, usualSftpPort, type FleetKeyType, type SftpAccessInput } from '../../shared';
import { PublicKey } from '../bootstrap/PublicKey';
import { useChange } from '../common/useChange';
import { fieldRule } from '../integrations/savedKeys';

interface SftpAccessFormProps {
  machineId: string;
  access: SftpStorage['access'] | null;
  publicKeys: SftpPage['publicKeys'];
}

type Entered = Pick<SftpAccessInput, 'host' | 'port' | 'username' | 'basePath' | 'authMethod'> & {
  password?: string;
  keyType: FleetKeyType;
};

/** Enters or replaces the login. Folded away once there is one. */
export function SftpAccessForm({ machineId, access, publicKeys }: SftpAccessFormProps) {
  const fields = <AccessFields machineId={machineId} access={access} publicKeys={publicKeys} />;
  if (!access) return <section aria-label="Login">{fields}</section>;
  return (
    <section aria-label="Login">
      <Collapse items={[{ key: 'login', label: 'Change or remove the login', children: fields }]} />
    </section>
  );
}

function AccessFields({ machineId, access, publicKeys }: SftpAccessFormProps) {
  const [form] = Form.useForm<Entered>();
  const [isSaving, setIsSaving] = useState(false);
  const change = useChange();
  const method = Form.useWatch('authMethod', form);
  const save = async ({ password, keyType: chosen, authMethod, ...place }: Entered) => {
    setIsSaving(true);
    const isWithKey = authMethod === 'fleet_key';
    const isSaved = await change(
      () =>
        saveAccessToSftp({
          data: {
            machineId,
            ...place,
            authMethod,
            keyType: isWithKey ? chosen : null,
            password: isWithKey ? null : password || null,
          },
        }),
      'Saved. Fleet is contacting the storage',
    );
    if (isSaved) form.resetFields(['password']);
    setIsSaving(false);
  };
  const hasPassword = access?.authMethod === 'password';
  return (
    <Form
      form={form}
      name="sftp-access"
      layout="vertical"
      initialValues={{
        host: access?.host,
        port: access?.port ?? usualSftpPort,
        username: access?.username,
        basePath: access?.basePath ?? '.',
        authMethod: access?.authMethod ?? 'fleet_key',
        keyType: access?.keyType ?? 'ed25519',
      }}
      onFinish={(entered) => void save(entered)}
    >
      <div className="grid grid-cols-1 gap-x-4 sm:grid-cols-2">
        <Form.Item name="host" label="Host" validateTrigger="onBlur" rules={[fieldRule(sftpFieldSchemas.host)]}>
          <Input autoComplete="off" autoCapitalize="none" placeholder="storage.example.dev" />
        </Form.Item>
        <Form.Item name="port" label="Port" validateTrigger="onBlur" rules={[fieldRule(sftpFieldSchemas.port)]}>
          <InputNumber className="w-32" controls={false} />
        </Form.Item>
        <Form.Item name="username" label="User" validateTrigger="onBlur" rules={[fieldRule(sftpFieldSchemas.username)]}>
          <Input autoComplete="off" autoCapitalize="none" />
        </Form.Item>
        <Form.Item
          name="basePath"
          label="Folder"
          extra="The folder that Fleet reads. A dot stands for the folder you start in after the login."
          validateTrigger="onBlur"
          rules={[fieldRule(sftpFieldSchemas.basePath)]}
        >
          <Input autoComplete="off" autoCapitalize="none" />
        </Form.Item>
      </div>
      <Form.Item name="authMethod" label="Fleet logs in with">
        <Radio.Group
          options={[
            { value: 'fleet_key', label: "Fleet's key, recommended" },
            { value: 'password', label: 'A password' },
          ]}
        />
      </Form.Item>
      {method === 'password' && (
        <Form.Item
          name="password"
          label="Password"
          extra={
            hasPassword
              ? 'Leave it empty to keep the saved password. If you change the host, port or user, enter it again.'
              : 'Fleet keeps it encrypted and never shows it again.'
          }
          validateTrigger="onBlur"
          rules={hasPassword ? [] : [fieldRule(sftpFieldSchemas.password)]}
        >
          <Input.Password autoComplete="new-password" visibilityToggle={false} />
        </Form.Item>
      )}
      {method === 'fleet_key' &&
        (publicKeys ? (
          <Form.Item name="keyType" noStyle>
            <KeyToAdd keys={publicKeys} />
          </Form.Item>
        ) : (
          <Alert
            className="mb-4"
            type="warning"
            showIcon
            title="Fleet has no SSH key yet. The worker creates it when it starts"
          />
        ))}
      <p className="mt-0 mb-4 text-text-secondary">
        Use a read-only login if the provider offers one. Then someone who gains access to Fleet cannot delete your
        backups.
      </p>
      <Space wrap>
        <Button type="primary" htmlType="submit" loading={isSaving}>
          {access ? 'Save the login' : 'Save and read the fingerprint'}
        </Button>
        {access && <RemoveLogin machineId={machineId} />}
      </Space>
    </Form>
  );
}

export function RemoveLogin({ machineId, onRemoved }: { machineId: string; onRemoved?: () => void }) {
  const change = useChange();
  const remove = async () => {
    const isRemoved = await change(() => removeAccessToSftp({ data: { machineId } }), 'Login removed');
    if (isRemoved) onRemoved?.();
  };
  return (
    <Popconfirm
      title="Remove the login?"
      description="Fleet deletes the password, the watched folders and everything it read. Nothing changes on the storage."
      okText="Remove"
      onConfirm={() => void remove()}
    >
      <Button danger>Remove the login</Button>
    </Popconfirm>
  );
}

interface KeyToAddProps {
  keys: NonNullable<SftpPage['publicKeys']>;
  /** From the form around it. */
  value?: FleetKeyType;
  onChange?: (keyType: FleetKeyType) => void;
}

/** Fleet's public key in both forms that providers take. */
function KeyToAdd({ keys, value: keyType = 'ed25519', onChange }: KeyToAddProps) {
  const { rfc4716 } = keys[keyType];
  return (
    <>
      <p className="mt-0 mb-2">Add this public key to the storage account at the provider first:</p>
      <PublicKey
        keys={{ ed25519: keys.ed25519.openSsh, rsa4096: keys.rsa4096.openSsh }}
        value={keyType}
        {...(onChange && { onChange })}
      />
      <Collapse
        className="mb-6"
        size="small"
        items={[
          {
            key: 'rfc4716',
            label: 'The same key in RFC 4716 format, which a few providers require',
            children: (
              <Typography.Paragraph
                copyable={{ text: rfc4716 }}
                className="mb-0 max-h-60 overflow-y-auto font-mono break-all whitespace-pre-wrap"
              >
                {rfc4716}
              </Typography.Paragraph>
            ),
          },
        ]}
      />
    </>
  );
}
