import { Button, InputNumber, Space } from 'antd';
import { useState } from 'react';
import { buildIdentifier, largestSequence, smallestSequence, splitIdentifier } from '../../shared';

interface IdentifierFieldProps {
  suggested: string;
  value: string;
  onChange: (identifier: string) => void;
}

/** Shows the identifier that Fleet suggests, and lets the owner take another number. */
export function IdentifierField({ suggested, value, onChange }: IdentifierFieldProps) {
  const [isChanging, setIsChanging] = useState(false);
  const { roleCode, locationCode, sequence } = splitIdentifier(suggested);
  return (
    <Space wrap>
      <strong className="font-mono text-lg" data-testid="identifier">
        {value}
      </strong>
      {isChanging ? (
        <InputNumber
          aria-label="Number in the identifier"
          min={smallestSequence}
          max={largestSequence}
          precision={0}
          defaultValue={sequence}
          onChange={(number) => onChange(buildIdentifier({ roleCode, sequence: number ?? sequence, locationCode }))}
        />
      ) : (
        <Button type="link" size="small" onClick={() => setIsChanging(true)}>
          Use another number
        </Button>
      )}
    </Space>
  );
}
