import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Form, Select } from 'antd';
import { chooseOutsideMachine, outsideMachineQuery } from '../../functions/checks';
import { chooseOutsideMachineSchema } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { SettingCard } from '../common/SettingCard';

const none = 'none';

interface Typed {
  machineId: string;
}

const toTyped = (machineId: string | null): Typed => ({ machineId: machineId ?? none });
const toMachineId = ({ machineId }: Typed) => (machineId === none ? null : machineId);

/** Which machine tries the addresses that the central machine cannot try itself. */
export function OutsideMachine() {
  const {
    data: { chosen, problem, candidates },
  } = useSuspenseQuery(outsideMachineQuery());
  const options = [
    { value: none, label: 'None' },
    ...candidates.map(({ id, name }) => ({ value: id, label: name })),
    // One that Fleet does not check any more stays visible until the owner chooses another.
    ...(chosen && !candidates.some(({ id }) => id === chosen.id) ? [{ value: chosen.id, label: chosen.name }] : []),
  ];
  return (
    <SettingCard
      title="Machine that checks from outside"
      name="outside-machine"
      saved={chosen?.id ?? null}
      toTyped={toTyped}
      toValue={toMachineId}
      schema={chooseOutsideMachineSchema.shape.value}
      save={(data) => chooseOutsideMachine({ data })}
      success="Saved. The next check uses this machine"
    >
      <p className="mb-4">
        Fleet tries the public IPv4 addresses of your machines from the Fleet host. The Fleet host cannot check its own
        addresses from outside, and it has no IPv6. Choose a rented machine that checks those. It needs IPv6 itself to
        check IPv6 addresses.
      </p>
      <p className="mb-4">
        Fleet logs in there as it does for a check, and tries a few ports. Nothing is installed. Without such a machine,
        these addresses are shown as "not checked".
      </p>
      {problem && (
        <Alert
          className="mb-4"
          type="warning"
          showIcon
          title={<LinkedText text={`It cannot check right now: ${problem}`} />}
        />
      )}
      <Form.Item
        name="machineId"
        label="Machine"
        extra={candidates.length === 0 && 'Fleet has not set up another rented machine yet.'}
      >
        <Select className="w-full max-w-sm" options={options} />
      </Form.Item>
    </SettingCard>
  );
}
