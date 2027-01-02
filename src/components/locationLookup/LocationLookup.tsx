import { useSuspenseQuery } from '@tanstack/react-query';
import { Divider } from 'antd';
import { iplocateQuery, maxmindQuery } from '../../functions/integrations';
import { IntegrationCard } from '../integrations/IntegrationCard';
import { FallbackDatabaseForm } from './FallbackDatabaseForm';
import { IplocateForm } from './IplocateForm';
import { describeFallback, describeIplocate } from './lookupStatus';
import { MaxmindForm } from './MaxmindForm';

/** Who says where an address is, in the order in which Fleet asks. Every part is optional. */
export function LocationLookup() {
  return (
    <div>
      <p className="m-0">
        Fleet looks up where your machines&apos; public addresses are, and suggests the location when you add a machine.
        It uses iplocate.io first if it has an API key. Without a key, or if iplocate.io returns no result, it uses a
        database on the Fleet host. You do not need to enter anything for that.
      </p>
      <Divider />
      <IplocateForm />
      <Divider />
      <FallbackDatabaseForm />
      <Divider />
      <MaxmindForm />
    </div>
  );
}

export function LocationLookupCard() {
  const { data: iplocate } = useSuspenseQuery(iplocateQuery());
  const { data: maxmind } = useSuspenseQuery(maxmindQuery());
  const parts = [describeFallback(maxmind), ...(iplocate.state === 'missing' ? [] : [describeIplocate(iplocate)])];
  const status = parts.find(({ color }) => color === 'error' || color === 'warning') ??
    parts.find(({ color }) => color !== 'success') ?? { color: 'success', text: 'Working' };
  return (
    <IntegrationCard title="Location lookup" name="location-lookup" status={status}>
      <LocationLookup />
    </IntegrationCard>
  );
}
