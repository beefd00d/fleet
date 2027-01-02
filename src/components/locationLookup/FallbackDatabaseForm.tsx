import { useSuspenseQuery } from '@tanstack/react-query';
import { Alert, Button, Form, Radio } from 'antd';
import { chooseFallback, maxmindQuery } from '../../functions/integrations';
import type { FallbackDatabase } from '../../shared';
import { LinkedText } from '../common/LinkedText';
import { useSettingForm } from '../common/useSettingForm';
import { LookupSourceLink } from '../locations/LookupSourceLink';
import { LookupPart } from './LookupPart';
import { describeFallback, findGeoLiteProblem, type MaxmindAccess } from './lookupStatus';

interface Typed {
  database: FallbackDatabase;
}

const toTyped = (database: FallbackDatabase): Typed => ({ database });

/** Chooses the database on Fleet's own machine that answers when iplocate.io does not. */
export function FallbackDatabaseForm() {
  const { data: access } = useSuspenseQuery(maxmindQuery());
  const { chosen } = access.fallback;
  const { form, isChanged, isSaving, submit } = useSettingForm<FallbackDatabase, Typed>({
    saved: chosen,
    toTyped,
    save: (data) => chooseFallback({ data }),
  });
  // What is chosen stays selectable while its keys do not work.
  const canChooseGeoLite = chosen === 'geolite2' || (access.state === 'set' && access.check?.problems.length === 0);
  return (
    <LookupPart title="2. Fallback database" name="fallback-database" status={describeFallback(access)}>
      <FallbackState access={access} />
      <Form
        form={form}
        name="fallback-database"
        layout="vertical"
        initialValues={toTyped(chosen)}
        onFinish={(typed) => void submit(typed, typed.database)}
      >
        <Form.Item
          name="database"
          label="Fleet asks"
          extra={
            canChooseGeoLite
              ? 'Fleet downloads only the database that you choose.'
              : 'To choose GeoLite2, first save a working MaxMind account ID and license key below.'
          }
        >
          <Radio.Group
            className="flex flex-col gap-1"
            options={[
              { value: 'db-ip', label: 'DB-IP City Lite, which does not need a key' },
              {
                value: 'geolite2',
                // The colour of a disabled one is too faint to read.
                label: <span className="text-text">MaxMind GeoLite2, which also identifies the network</span>,
                disabled: !canChooseGeoLite,
              },
            ]}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" loading={isSaving} disabled={!isChanged}>
          Save
        </Button>
      </Form>
    </LookupPart>
  );
}

function FallbackState({ access }: { access: MaxmindAccess }) {
  const { chosen, isDbIpReady, geoLiteFrom, downloadProblem } = access.fallback;
  if (chosen === 'db-ip') {
    return (
      <>
        <p className="m-0">
          {isDbIpReady ? 'DB-IP City Lite is in use' : 'Fleet does not have DB-IP City Lite yet, and will download it'}{' '}
          (
          <LookupSourceLink source="db-ip" />
          ). It gives the city of an address.
        </p>
        {!isDbIpReady && downloadProblem !== null && (
          <Alert
            type="warning"
            showIcon
            title={<LinkedText text={downloadProblem} />}
            description="Fleet tries again every hour. Until then only iplocate.io can find a location."
          />
        )}
      </>
    );
  }
  const problem = findGeoLiteProblem(access);
  const substitute = isDbIpReady
    ? 'Fleet uses DB-IP City Lite until GeoLite2 works'
    : 'Fleet does not have DB-IP City Lite yet either, so only iplocate.io can find a location';
  return (
    <>
      <p className="m-0">
        {geoLiteFrom === null
          ? `Fleet does not have GeoLite2 yet. ${substitute}.`
          : `GeoLite2 of ${geoLiteFrom} is in use.`}{' '}
        This product includes GeoLite Data created by MaxMind, available from{' '}
        <a href="https://www.maxmind.com" target="_blank" rel="noreferrer">
          https://www.maxmind.com
        </a>
        .
      </p>
      {problem !== null && (
        <Alert
          type="warning"
          showIcon
          title={<LinkedText text={problem} />}
          description={
            geoLiteFrom === null
              ? `${substitute}.`
              : 'Fleet still uses the version that it has. The license allows that until the version is 30 days old. After that, Fleet uses DB-IP City Lite.'
          }
        />
      )}
    </>
  );
}
