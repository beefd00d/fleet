import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import {
  requestDomainReading,
  setDomainManaged,
  settleOutsideChange as settle,
  takeOverRecords as takeOver,
} from '../server/dns/changeDomains';
import { readDomainList, readDomainPage } from '../server/dns/domainPages';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  domainNameSchema,
  noInputSchema,
  recordIdsSchema,
  setManagedSchema,
  settleOutsideChangeSchema,
} from '../shared';

const domainsKey = ['domains'];

export const fetchDomains = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readDomainList(getDatabase(), getWebSettings()));

export const fetchDomain = createServerFn({ method: 'GET' })
  .validator(domainNameSchema)
  .handler(({ data }) => readDomainPage(getDatabase(), getWebSettings(), data.name));

export const domainsQuery = () => queryOptions({ queryKey: [...domainsKey, 'list'], queryFn: () => fetchDomains() });

export const domainQuery = (name: string) =>
  queryOptions({ queryKey: [...domainsKey, name], queryFn: () => fetchDomain({ data: { name } }) });

/** Asks the provider for the domains and their records, as the schedule does every 15 minutes. */
export const readDomainsNow = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(() => requestDomainReading(getDatabase()));

export const saveManaged = createServerFn({ method: 'POST' })
  .validator(setManagedSchema)
  .handler(({ data, context }) => setDomainManaged(getDatabase(), data, actorOf(context)));

export const takeOverRecords = createServerFn({ method: 'POST' })
  .validator(recordIdsSchema)
  .handler(({ data, context }) => takeOver(getDatabase(), data.recordIds, actorOf(context)));

export const settleOutsideChange = createServerFn({ method: 'POST' })
  .validator(settleOutsideChangeSchema)
  .handler(({ data, context }) => settle(getDatabase(), data, actorOf(context)));
