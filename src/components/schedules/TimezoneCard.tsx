import { Button, Form, Select } from 'antd';
import { useSyncExternalStore } from 'react';
import { changeTimezone } from '../../functions/schedules';
import { listTimezones, timezoneSchema, toCurrentTimezone } from '../../shared';
import { SettingCard } from '../common/SettingCard';

interface Typed {
  timezone: string;
}

const toTyped = (timezone: string): Typed => ({ timezone });
const toTimezone = ({ timezone }: Typed) => timezone;

const neverChanges = () => () => undefined;

/** Null on the server, which does not know it, and for a name that Fleet could not use. */
const useDeviceTimezone = (): string | null =>
  useSyncExternalStore(
    neverChanges,
    () => {
      const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
      return timezoneSchema.safeParse(timeZone).success ? toCurrentTimezone(timeZone) : null;
    },
    () => null,
  );

const spaced = (text: string) => text.replaceAll('_', ' ').toLowerCase();
const isMatch = (typed: string, option?: { value: string }) => spaced(option?.value ?? '').includes(spaced(typed));

/** One for all of Fleet. It does not follow the browser, because a schedule such as 02:00 must not move when the owner travels. */
export function TimezoneCard({ timezone }: { timezone: string }) {
  const device = useDeviceTimezone();
  // That of the installation or the device can be a name that is not in the list.
  const names = new Set([timezone, ...(device ? [device] : []), ...listTimezones()]);
  return (
    <div data-testid="timezone">
      <SettingCard
        title="Timezone"
        name="timezone"
        saved={timezone}
        toTyped={toTyped}
        toValue={toTimezone}
        schema={timezoneSchema}
        save={(data) => changeTimezone({ data })}
        success="Saved. Times and schedules follow it from now on"
      >
        <p className="mb-4">
          All times in Fleet are shown in this timezone, and schedules run by it. After a change, Fleet also starts a
          job on each machine that installs its updates at a set time.
        </p>
        <Form.Item
          name="timezone"
          label="Timezone"
          extra={device !== null && device !== timezone && <DeviceHint device={device} />}
        >
          <Select
            className="w-full max-w-sm"
            options={[...names].toSorted().map((name) => ({ value: name, label: name }))}
            showSearch={{ filterOption: isMatch }}
          />
        </Form.Item>
      </SettingCard>
    </div>
  );
}

function DeviceHint({ device }: { device: string }) {
  const form = Form.useFormInstance<Typed>();
  return (
    <>
      This device is in {device}.{' '}
      <Button type="link" size="small" className="px-0" onClick={() => form.setFieldsValue(toTyped(device))}>
        Use it
      </Button>
    </>
  );
}
