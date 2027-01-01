import { Button, Select } from 'antd';
import { useMemo, useState, useSyncExternalStore } from 'react';
import { changeTimezone } from '../../functions/schedules';
import { describeTimezone, findTimezone, listTimezones } from '../../shared';
import { useChange } from '../common/useChange';
import { GuideLink } from '../guides/GuideLink';
import { guideLinks } from '../guides/guideLinks';

const neverChanges = () => () => undefined;

/** Null on the server, which does not know it, and for a name that Fleet could not use. */
const useDeviceTimezone = (): string | null =>
  useSyncExternalStore(
    neverChanges,
    () => findTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone),
    () => null,
  );

const toOption = (name: string) => ({ value: name, label: describeTimezone(name) });

/** All with the offset of now, which takes too long to work out for a page that only shows the line. */
function listOptions(present: string[]) {
  const { unitedStates, utc, others } = listTimezones(present);
  return [
    { label: 'United States', options: unitedStates.map(toOption) },
    toOption(utc),
    { label: 'Other timezones', options: others.map(toOption) },
  ];
}

const plain = (text: string) => text.replaceAll('_', ' ').replaceAll('−', '-').toLowerCase();
/** Of an entry and not of a group. "utc-6" finds the same as "utc-06". */
const isMatch = (typed: string, option?: object) => {
  if (!option || !('value' in option) || !('label' in option)) return false;
  const label = plain(String(option.label));
  return label.includes(plain(typed)) || label.replace(/([+-])0/, '$1').includes(plain(typed));
};

/** The only setting that is saved as soon as it is chosen: it changes what the pages show, and never when something happens. */
export function TimezoneLine({ timezone }: { timezone: string }) {
  const device = useDeviceTimezone();
  const [chosen, setChosen] = useState<string | null>(null);
  const change = useChange();
  const [isOpen, setIsOpen] = useState(false);
  const options = useMemo(() => (isOpen ? listOptions([timezone]) : [toOption(timezone)]), [isOpen, timezone]);
  const save = async (name: string) => {
    if (name === timezone) return;
    setChosen(name);
    await change(() => changeTimezone({ data: { timezone: name } }), `Times are now shown in ${name}`);
    setChosen(null);
  };
  return (
    <div data-testid="timezone" className="flex flex-wrap items-center gap-x-1">
      <span>Times are shown in</span>
      <Select
        aria-label="Timezone"
        variant="borderless"
        size="small"
        className="max-w-full font-semibold max-md:h-11"
        popupMatchSelectWidth={false}
        value={chosen ?? timezone}
        labelRender={({ value }) => describeTimezone(String(value))}
        onOpenChange={setIsOpen}
        loading={chosen !== null}
        disabled={chosen !== null}
        options={options}
        showSearch={{ filterOption: isMatch }}
        onChange={(name) => void save(name)}
      />
      <GuideLink to={guideLinks.timezone} iconLabel="About the timezone" />
      {device !== null && device !== timezone && (
        <span>
          This device is set to {device}.{' '}
          <Button
            type="link"
            size="small"
            className="px-0 max-md:h-11"
            disabled={chosen !== null}
            onClick={() => void save(device)}
          >
            Use it
          </Button>
        </span>
      )}
    </div>
  );
}
