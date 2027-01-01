import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { readJobProgress, type JobProgress } from '../server/jobs/readJobProgress';
import { noInputSchema } from '../shared';
import { jobProgressKey, removeUnusedData, throwAwayOldData } from './oldData';

const followMilliseconds = 1000;
/** For a job that was started somewhere else. */
const idleMilliseconds = 10_000;

export const fetchJobProgress = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readJobProgress(getDatabase()));

/** Followed by every page. When a job or a step of one has ended, everything that was read before is thrown away. */
export const jobProgressQuery = (queryClient: QueryClient) =>
  queryOptions({
    queryKey: jobProgressKey,
    queryFn: async () => {
      const before = queryClient.getQueryData<JobProgress>(jobProgressKey);
      const progress = await fetchJobProgress();
      if (before && before.lastEnd !== progress.lastEnd) throwAwayOldData(queryClient);
      return progress;
    },
    refetchInterval: ({ state }) => (state.data?.hasUnfinished ? followMilliseconds : idleMilliseconds),
  });

/** For a page that opens. Until the end of a job is noticed, what was read before can be old already. */
export function removeUnusedDuringJob(queryClient: QueryClient) {
  if (queryClient.getQueryData<JobProgress>(jobProgressKey)?.hasUnfinished) removeUnusedData(queryClient);
}
