import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import {
  requestDomainReading,
  setDomainManaged,
  settleOutsideChange as settle,
  takeOverRecords as takeOver,
} from '../server/dns/changeDomains';
import {
  deleteRecords as removeRecords,
  listOutdatedRecords,
  listPointTargets,
  pointName as point,
  saveOtherRecord as saveOther,
  startServiceCheck as startCheck,
  undoSave as undo,
  updateAddresses as followAddresses,
} from '../server/dns/changeNames';
import { readDomainList, readDomainPage } from '../server/dns/domainPages';
import { readServiceCheck } from '../server/jobs/readJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import {
  deleteRecordsSchema,
  domainNameSchema,
  jobIdSchema,
  noInputSchema,
  pointNameSchema,
  recordIdsSchema,
  saveOtherRecordSchema,
  setManagedSchema,
  settleOutsideChangeSchema,
  undoSaveSchema,
  updateAddressesSchema,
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

export const fetchPointTargets = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listPointTargets(getDatabase()));

export const pointTargetsQuery = () =>
  queryOptions({ queryKey: [...domainsKey, 'targets'], queryFn: () => fetchPointTargets() });

export const fetchOutdatedRecords = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => listOutdatedRecords(getDatabase()));

export const outdatedRecordsQuery = () =>
  queryOptions({ queryKey: [...domainsKey, 'outdated'], queryFn: () => fetchOutdatedRecords() });

/** Has the worker look at the machine. Follow the job, and read what it found with `serviceCheckQuery`. */
export const startServiceCheck = createServerFn({ method: 'POST' })
  .validator(pointNameSchema)
  .handler(({ data }) => startCheck(getDatabase(), data));

export const fetchServiceCheck = createServerFn({ method: 'GET' })
  .validator(jobIdSchema)
  .handler(({ data }) => readServiceCheck(getDatabase(), data.jobId));

export const serviceCheckQuery = (jobId: string) =>
  queryOptions({ queryKey: [...domainsKey, 'check', jobId], queryFn: () => fetchServiceCheck({ data: { jobId } }) });

export const pointName = createServerFn({ method: 'POST' })
  .validator(pointNameSchema)
  .handler(({ data, context }) => point(getDatabase(), data, actorOf(context)));

export const saveOtherRecord = createServerFn({ method: 'POST' })
  .validator(saveOtherRecordSchema)
  .handler(({ data, context }) => saveOther(getDatabase(), data, actorOf(context)));

export const deleteRecords = createServerFn({ method: 'POST' })
  .validator(deleteRecordsSchema)
  .handler(({ data, context }) => removeRecords(getDatabase(), data, actorOf(context)));

export const undoSave = createServerFn({ method: 'POST' })
  .validator(undoSaveSchema)
  .handler(({ data, context }) => undo(getDatabase(), data, actorOf(context)));

export const updateAddresses = createServerFn({ method: 'POST' })
  .validator(updateAddressesSchema)
  .handler(({ data, context }) => followAddresses(getDatabase(), data, actorOf(context)));
