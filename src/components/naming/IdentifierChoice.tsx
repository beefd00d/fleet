import { Alert, Form, Radio } from 'antd';
import { IdentifierField } from './IdentifierField';
import type { useIdentifier } from './useIdentifier';

interface IdentifierChoiceProps extends ReturnType<typeof useIdentifier> {
  /** The one that the machine has. */
  current: string | null;
  takesNew: boolean;
  onTakesNew: (takesNew: boolean) => void;
}

/** Whether a machine with another role or location takes the identifier that fits them. */
export function IdentifierChoice({
  current,
  suggested,
  identifier,
  identifierProblem,
  setIdentifier,
  takesNew,
  onTakesNew,
}: IdentifierChoiceProps) {
  return (
    <>
      {(identifier || identifierProblem) && (
        <Form.Item label="Identifier" extra="The name stays the same.">
          <Radio.Group
            name="identifier"
            className="flex flex-col gap-2"
            value={takesNew}
            onChange={(event) => onTakesNew(event.target.value as boolean)}
          >
            <div className="flex flex-wrap items-center">
              <Radio value disabled={!identifier}>
                Take the new one:
              </Radio>
              {suggested && identifier ? (
                <IdentifierField key={suggested} suggested={suggested} value={identifier} onChange={setIdentifier} />
              ) : (
                'none'
              )}
            </div>
            <Radio value={false}>Keep {current}</Radio>
          </Radio.Group>
        </Form.Item>
      )}
      {identifierProblem && <Alert className="mb-4" type="warning" showIcon title={identifierProblem} />}
    </>
  );
}
