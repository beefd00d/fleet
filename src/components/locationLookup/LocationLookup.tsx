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
        Fleet looks up where the public addresses of your machines are, and suggests the location when you add one. It
        asks iplocate.io first, when it has an API key. Without one, or when iplocate.io has no answer, it asks a
        database on its own machine. You need to enter nothing for that.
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
