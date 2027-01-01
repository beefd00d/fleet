import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Card, Form, Select } from 'antd';
import { chooseOutsideMachine, outsideMachineQuery } from '../../functions/checks';
import { useSettingForm } from '../common/useSettingForm';

const none = 'none';

interface Typed {
  machineId: string;
}

const toTyped = (machineId: string | null): Typed => ({ machineId: machineId ?? none });

/** Which machine tries the addresses that the central machine cannot try itself. */
export function OutsideMachine() {
  const { data } = useSuspenseQuery(outsideMachineQuery());
  const { chosen, problem, candidates } = data;
  const saved = chosen?.id ?? null;
  const { form, isChanged, isSaving, submit } = useSettingForm<string | null, Typed>({
    saved,
    toTyped,
    save: (change) => chooseOutsideMachine({ data: change }),
    success: 'Saved. The next check uses it',
  });
  const options = [
    { value: none, label: 'None' },
    ...candidates.map(({ id, name }) => ({ value: id, label: name })),
    // One that Fleet does not check any more stays visible until the owner chooses another.
    ...(chosen && !candidates.some(({ id }) => id === chosen.id) ? [{ value: chosen.id, label: chosen.name }] : []),
  ];
  return (
    <Card title="The machine that looks from outside" className="max-w-3xl">
      <p className="mb-4">
        Fleet tries the public IPv4 addresses of your machines from the central machine. It cannot see its own addresses
        from outside, and it has no IPv6. Choose a rented machine that tries those. It needs IPv6 to try IPv6 addresses.
      </p>
      <p className="mb-4">
        Fleet logs in there as it does for a check, and tries a few ports. Nothing is installed. Without such a machine
        these addresses are shown as "not checked".
      </p>
      {problem && <Alert className="mb-4" type="warning" showIcon title={`It cannot look now: ${problem}`} />}
      <Form
        form={form}
        name="outside-machine"
        layout="vertical"
        initialValues={toTyped(saved)}
        onFinish={(typed) => void submit(typed, typed.machineId === none ? null : typed.machineId)}
      >
        <Form.Item
          name="machineId"
          label="Machine"
          extra={candidates.length === 0 && 'There is no other rented machine that Fleet has set up yet.'}
        >
          <Select className="w-full max-w-sm" options={options} />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged}>
          Save
        </Button>
      </Form>
    </Card>
  );
}
