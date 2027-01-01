import { useSuspenseQuery } from '@tanstack/react-query';
import { Form, Input } from 'antd';
import { benchmarkSettingsQuery, saveSettingsOfBenchmarks } from '../../functions/benchmarks';
import {
  benchmarkSettingsSchema,
  firstBenchmarkSettings,
  limitGigabytesSchema,
  type BenchmarkSettings,
} from '../../shared';
import { numberRule, toNumber } from '../common/numberFields';
import { SettingCard } from '../common/SettingCard';
import { BenchmarkPlaces } from './BenchmarkPlaces';

type Typed = Omit<BenchmarkSettings, 'limitGigabytes'> & { limitGigabytes: string };

const toTyped = ({ limitGigabytes, places }: BenchmarkSettings): Typed => ({
  limitGigabytes: String(limitGigabytes),
  places,
});
const toSettings = ({ limitGigabytes, places }: Typed) => ({ limitGigabytes: toNumber(limitGigabytes), places });

/** For all machines. Whether a machine has a network test is decided on its own page. */
export function BenchmarkSettingsForm() {
  const { data: settings } = useSuspenseQuery(benchmarkSettingsQuery());
  return (
    <SettingCard
      title="Network test"
      name="benchmarks"
      saved={settings}
      toTyped={toTyped}
      toValue={toSettings}
      schema={benchmarkSettingsSchema}
      first={firstBenchmarkSettings}
      save={(data) => saveSettingsOfBenchmarks({ data })}
    >
      <p className="mb-4">
        Every benchmark with a network test measures the speed to and from these locations. Their servers belong to
        third parties.
      </p>
      <Form.Item
        name="limitGigabytes"
        label="Traffic limit per run"
        extra="Inbound and outbound together. A machine with a small allowance uses at most 1% of it."
        rules={[numberRule(limitGigabytesSchema)]}
      >
        <Input inputMode="numeric" autoComplete="off" suffix="GB" className="max-w-40" />
      </Form.Item>
      <Form.Item name="places" noStyle>
        <BenchmarkPlaces />
      </Form.Item>
    </SettingCard>
  );
}
