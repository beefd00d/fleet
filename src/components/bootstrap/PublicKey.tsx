import { Button, Radio, Space, Typography } from 'antd';
import type { FleetKeyType, MachineAccess } from '../../shared';
import { publicKeyFileOf } from './setupCommands';

export type PublicKeys = NonNullable<MachineAccess['publicKeys']>;

interface PublicKeyProps {
  keys: PublicKeys;
  /** From the form around it: Fleet logs in with the key that is chosen here. */
  value?: FleetKeyType;
  onChange?: (keyType: FleetKeyType) => void;
}

/** Fleet's public key, to copy or to save as a file. */
export function PublicKey({ keys, value: keyType = 'ed25519', onChange }: PublicKeyProps) {
  const key = keys[keyType];
  return (
    <section aria-label="Fleet's public key" className="mb-6">
      <Space wrap className="mb-2">
        <Radio.Group
          name="key-type"
          optionType="button"
          buttonStyle="solid"
          size="small"
          value={keyType}
          onChange={(event) => onChange?.(event.target.value as FleetKeyType)}
          options={[
            { value: 'ed25519', label: 'Ed25519' },
            { value: 'rsa4096', label: 'RSA 4096' },
          ]}
        />
        <Button size="small" href={`data:text/plain,${encodeURIComponent(`${key}\n`)}`} download={publicKeyFileOf(keyType)}>
          Download public key
        </Button>
      </Space>
      <Typography.Paragraph
        copyable
        className="mb-1 max-h-40 overflow-y-auto rounded-lg border border-border p-3 font-mono break-all"
      >
        {key}
      </Typography.Paragraph>
      <span className="text-text-secondary">
        Fleet logs in with the one that you choose here. Choose RSA only when the provider does not accept Ed25519.
      </span>
    </section>
  );
}
