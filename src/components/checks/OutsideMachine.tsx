import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Card, Select } from 'antd';
import { chooseOutsideMachine, outsideMachineQuery } from '../../functions/checks';
import { useChange } from '../common/useChange';

const none = 'none';

/** Which machine tries the addresses that the central machine cannot try itself. */
export function OutsideMachine() {
  const { data } = useSuspenseQuery(outsideMachineQuery());
  const change = useChange();
  const { chosen, problem, candidates } = data;
  const options = [
    { value: none, label: 'None' },
    ...candidates.map(({ id, name }) => ({ value: id, label: name })),
    // One that Fleet does not check any more stays visible until the owner chooses another.
    ...(chosen && !candidates.some(({ id }) => id === chosen.id) ? [{ value: chosen.id, label: chosen.name }] : []),
  ];
  return (
    <Card size="small" title="The machine that looks from outside" className="max-w-3xl">
      <p className="mt-0">
        Fleet tries the public IPv4 addresses of your machines from the central machine. It cannot see its own addresses
        from outside, and it has no IPv6. Choose a rented machine that tries those. It needs IPv6 to try IPv6 addresses.
      </p>
      <p>
        Fleet logs in there as it does for a check, and tries a few ports. Nothing is installed. Without such a machine
        these addresses are shown as "not checked".
      </p>
      <Select
        aria-label="The machine that looks from outside"
        className="w-full max-w-sm"
        value={chosen?.id ?? none}
        options={options}
        onChange={(value) =>
          void change(
            () => chooseOutsideMachine({ data: { machineId: value === none ? null : value } }),
            'Saved. The next check uses it',
          )
        }
      />
      {candidates.length === 0 && (
        <p className="mb-0 text-text-secondary">There is no other rented machine that Fleet has set up yet.</p>
      )}
      {problem && <Alert className="mt-3" type="warning" showIcon title={`It cannot look now: ${problem}`} />}
    </Card>
  );
}
