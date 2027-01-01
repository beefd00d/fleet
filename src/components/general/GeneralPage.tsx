import { useSuspenseQuery } from '@tanstack/react-query';
import { Card } from 'antd';
import { generalSettingsQuery } from '../../functions/general';
import { ReservedNamesForm } from './ReservedNamesForm';
import { TimezoneLine } from './TimezoneLine';
import { WorkLimitsCard } from './WorkLimitsCard';

/** The settings of the whole installation that belong to no single feature. */
export function GeneralPage() {
  const {
    data: { timezone, limits, reservedNames },
  } = useSuspenseQuery(generalSettingsQuery());
  return (
    <div className="flex max-w-settings flex-col gap-4">
      <TimezoneLine timezone={timezone} />
      <WorkLimitsCard limits={limits} />
      <Card id="reserved-names-card" title="Reserved names" data-testid="reserved_names" className="scroll-mt-20">
        <ReservedNamesForm saved={reservedNames} />
      </Card>
    </div>
  );
}
