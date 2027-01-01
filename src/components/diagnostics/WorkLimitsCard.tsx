import { Form, Input } from 'antd';
import { changeWorkLimits } from '../../functions/diagnostics';
import { workLimitBounds, workLimitsSchema, type WorkLimits } from '../../shared';
import { numberRule, toNumbers, toTexts } from '../common/numberFields';
import { SettingCard } from '../common/SettingCard';

const { machinesAtOnce, jobsAtOnce } = workLimitBounds;

const fields = [
  {
    name: 'machinesAtOnce',
    label: 'Machines at the same time',
    bounds: machinesAtOnce,
    meaning:
      'How many machines scheduled tasks, such as the full check, run on at once. With a higher number, a pass over all machines finishes sooner, but Fleet needs more memory. Raise it if tasks often wait for a free slot.',
  },
  {
    name: 'jobsAtOnce',
    label: 'Jobs at the same time',
    bounds: jobsAtOnce,
    meaning:
      'How many setups and other jobs run at once, but never two on the same machine. Each needs about 150 MB of memory on the Fleet host.',
  },
] as const;

/** How much Fleet does at once. */
export function WorkLimitsCard({ limits }: { limits: WorkLimits }) {
  return (
    <SettingCard
      title="Work at the same time"
      name="work-limits"
      saved={limits}
      toTyped={toTexts<keyof WorkLimits>}
      toValue={toNumbers}
      schema={workLimitsSchema}
      save={(data) => changeWorkLimits({ data })}
      success="Saved. It takes effect immediately, without a restart"
    >
      <div className="grid gap-x-8 md:grid-cols-2">
        {fields.map(({ name, label, bounds, meaning }) => (
          <Form.Item
            key={name}
            name={name}
            label={label}
            extra={`${meaning} From ${bounds.lowest} to ${bounds.highest}, ${bounds.first} by default.`}
            rules={[numberRule(workLimitsSchema.shape[name])]}
          >
            <Input inputMode="numeric" autoComplete="off" className="max-w-40" />
          </Form.Item>
        ))}
      </div>
    </SettingCard>
  );
}
