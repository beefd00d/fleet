import { Button, Radio, Space, Typography } from 'antd';
import { useState } from 'react';
import type { MachineAccess } from '../../shared';
import { publicKeyFile } from './setupCommands';

type KeyFormat = keyof NonNullable<MachineAccess['publicKeys']>;

/** Fleet's public key, to copy or to save as a file. */
export function PublicKey({ keys }: { keys: NonNullable<MachineAccess['publicKeys']> }) {
  const [format, setFormat] = useState<KeyFormat>('ed25519');
  const key = keys[format];
  return (
    <section aria-label="Fleet's public key" className="mb-6">
      <Space wrap className="mb-2">
        <Radio.Group
          name="key-format"
          optionType="button"
          size="small"
          value={format}
          onChange={(event) => setFormat(event.target.value as KeyFormat)}
          options={[
            { value: 'ed25519', label: 'Ed25519' },
            { value: 'rsa4096', label: 'RSA 4096' },
          ]}
        />
        <Button size="small" href={`data:text/plain,${encodeURIComponent(`${key}\n`)}`} download={publicKeyFile}>
          Download public key
        </Button>
      </Space>
      <Typography.Paragraph
        copyable
        className="mb-1 max-h-40 overflow-y-auto rounded-lg border border-border p-3 font-mono break-all"
      >
        {key}
      </Typography.Paragraph>
      <span className="text-text-secondary">Choose RSA only when the provider does not accept Ed25519.</span>
    </section>
  );
}
