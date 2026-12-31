import { Button, Card, Form, InputNumber } from 'antd';
import { useState } from 'react';
import { changeWorkLimits } from '../../functions/diagnostics';
import { workLimitBounds, type WorkLimits } from '../../shared';
import { useChange } from '../common/useChange';

const { machinesAtOnce, jobsAtOnce } = workLimitBounds;

const fields = [
  {
    name: 'machinesAtOnce',
    label: 'Machines at the same time',
    bounds: machinesAtOnce,
    meaning:
      'On how many machines scheduled tasks work at once, such as the full check. With more, a round over all machines ends sooner, and Fleet needs more memory. When the wait is often for a free place, raise it.',
  },
  {
    name: 'jobsAtOnce',
    label: 'Jobs at the same time',
    bounds: jobsAtOnce,
    meaning:
      'How many setups and other jobs run at once, never two on one machine. Each needs about 150 MB of memory on the machine that Fleet runs on.',
  },
] as const;

/** How much Fleet does at once. */
export function WorkLimitsCard({ limits }: { limits: WorkLimits }) {
  const runChange = useChange();
  const [isBusy, setIsBusy] = useState(false);
  const save = async (values: WorkLimits) => {
    setIsBusy(true);
    await runChange(() => changeWorkLimits({ data: values }), 'Saved. It holds from now on, without a restart');
    setIsBusy(false);
  };
  return (
    <Card title="Work at the same time" size="small">
      <Form<WorkLimits>
        name="work-limits"
        layout="vertical"
        initialValues={limits}
        onFinish={(values) => void save(values)}
      >
        <div className="grid gap-x-8 md:grid-cols-2">
          {fields.map(({ name, label, bounds, meaning }) => (
            <Form.Item
              key={name}
              name={name}
              label={label}
              extra={`${meaning} From ${bounds.lowest} to ${bounds.highest}, at first ${bounds.first}.`}
              rules={[{ required: true, message: 'Enter a number' }]}
            >
              <InputNumber min={bounds.lowest} max={bounds.highest} precision={0} />
            </Form.Item>
          ))}
        </div>
        <Button htmlType="submit" loading={isBusy}>
          Save
        </Button>
      </Form>
    </Card>
  );
}
