import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { readFirewallPage } from '../server/firewall/readFirewallPage';
import { applyPreview, readPreview, startFirewallChange, startFix as start } from '../server/fixes/startFixes';
import { startNamesFix } from '../server/jobs/changeJobs';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { changeFirewallSchema, fixFindingSchema, jobIdSchema, machineIdSchema, namesFixSchema } from '../shared';
import { machinesKey } from './machines';

const previewPollMilliseconds = 1000;
/** A change shows only after the check that follows its job, and that check is no job. */
const refreshWhileChecking = 3000;

const optionsOf = (context: Parameters<typeof actorOf>[0]) => ({
  actor: actorOf(context),
  settings: getWebSettings(),
});

export const fetchFirewall = createServerFn({ method: 'GET' })
  .validator(machineIdSchema)
  .handler(({ data }) => readFirewallPage(getDatabase(), data.machineId, getWebSettings()));

export const firewallQuery = (machineId: string) =>
  queryOptions({
    queryKey: [...machinesKey, machineId, 'firewall'],
    queryFn: () => fetchFirewall({ data: { machineId } }),
    refetchInterval: ({ state }) => (state.data?.isChecking ? refreshWhileChecking : false),
  });

/** Lets the worker look at what a fix would change. */
export const startFix = createServerFn({ method: 'POST' })
  .validator(fixFindingSchema)
  .handler(({ data, context }) => start(getDatabase(), data, optionsOf(context)));

/** Lets the worker look at what another rule would change. */
export const previewFirewallChange = createServerFn({ method: 'POST' })
  .validator(changeFirewallSchema)
  .handler(({ data, context }) => startFirewallChange(getDatabase(), data, optionsOf(context)));

export const fetchPreview = createServerFn({ method: 'GET' })
  .validator(jobIdSchema)
  .handler(({ data }) => readPreview(getDatabase(), data.jobId));

export const previewQuery = (jobId: string) =>
  queryOptions({
    queryKey: ['preview', jobId],
    queryFn: () => fetchPreview({ data: { jobId } }),
    refetchInterval: ({ state }) => (state.data && state.data.state !== 'looking' ? false : previewPollMilliseconds),
  });

/** Makes the change that the owner has just seen. */
export const makePreviewedChange = createServerFn({ method: 'POST' })
  .validator(jobIdSchema)
  .handler(({ data, context }) => applyPreview(getDatabase(), data.jobId, optionsOf(context)));

export const fixNames = createServerFn({ method: 'POST' })
  .validator(namesFixSchema)
  .handler(({ data, context }) => startNamesFix(getDatabase(), data, optionsOf(context)));
