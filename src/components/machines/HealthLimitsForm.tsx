import { useSuspenseQuery } from '@tanstack/react-query';
import { Form, Input } from 'antd';
import { healthLimitsQuery, saveLimits } from '../../functions/monitoring';
import { firstHealthLimits, healthLimitsSchema, type HealthLimits } from '../../shared';
import { numberRule, toNumbers, toTexts } from '../common/numberFields';
import { SettingCard } from '../common/SettingCard';

const fields: { name: keyof HealthLimits; label: string; unit: string }[] = [
  { name: 'diskPercent', label: 'Disk usage', unit: '%' },
  { name: 'memoryPercent', label: 'RAM usage', unit: '%' },
  { name: 'trafficPercent', label: 'Monthly traffic allowance used', unit: '%' },
  { name: 'keyExpiryDays', label: 'Before a Tailscale key expires', unit: 'days' },
];

export function HealthLimitsForm() {
  const { data: limits } = useSuspenseQuery(healthLimitsQuery());
  return (
    <SettingCard
      title="Limits for a warning"
      name="health-limits"
      saved={limits}
      toTyped={toTexts<keyof HealthLimits>}
      toValue={toNumbers}
      schema={healthLimitsSchema}
      first={firstHealthLimits}
      save={(data) => saveLimits({ data })}
    >
      <p className="mb-4">A machine gets the Warning status when it reaches one of these limits.</p>
      {fields.map(({ name, label, unit }) => (
        <Form.Item key={name} name={name} label={label} rules={[numberRule(healthLimitsSchema.shape[name])]}>
          <Input inputMode="numeric" autoComplete="off" suffix={unit} className="max-w-40" />
        </Form.Item>
      ))}
    </SettingCard>
  );
}
