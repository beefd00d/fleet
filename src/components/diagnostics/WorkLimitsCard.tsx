import { Button, Card, Form, Input } from 'antd';
import { changeWorkLimits } from '../../functions/diagnostics';
import { workLimitBounds, workLimitsSchema, type WorkLimits } from '../../shared';
import { numberRule, toNumber, toTexts } from '../common/numberFields';
import { useSettingForm } from '../common/useSettingForm';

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

type Typed = Record<keyof WorkLimits, string>;

/** How much Fleet does at once. */
export function WorkLimitsCard({ limits }: { limits: WorkLimits }) {
  const { form, isChanged, isSaving, submit } = useSettingForm<WorkLimits, Typed>({
    saved: limits,
    toTyped: toTexts,
    save: (data) => changeWorkLimits({ data }),
    success: 'Saved. It holds from now on, without a restart',
  });
  const save = (typed: Typed) =>
    submit(
      typed,
      workLimitsSchema.parse({
        machinesAtOnce: toNumber(typed.machinesAtOnce),
        jobsAtOnce: toNumber(typed.jobsAtOnce),
      }),
    );
  return (
    <Card title="Work at the same time" className="max-w-3xl">
      <Form<Typed>
        form={form}
        name="work-limits"
        layout="vertical"
        initialValues={toTexts(limits)}
        onFinish={(typed) => void save(typed)}
      >
        <div className="grid gap-x-8 md:grid-cols-2">
          {fields.map(({ name, label, bounds, meaning }) => (
            <Form.Item
              key={name}
              name={name}
              label={label}
              extra={`${meaning} From ${bounds.lowest} to ${bounds.highest}, at first ${bounds.first}.`}
              rules={[numberRule(workLimitsSchema.shape[name])]}
            >
              <Input inputMode="numeric" autoComplete="off" className="max-w-40" />
            </Form.Item>
          ))}
        </div>
        <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged}>
          Save
        </Button>
      </Form>
    </Card>
  );
}
