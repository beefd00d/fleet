import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { readJobProgress, type JobProgress } from '../server/jobs/readJobProgress';
import { noInputSchema } from '../shared';
import { jobProgressKey, markAsOld, removeUnusedOldData } from './oldData';

const followMilliseconds = 1000;
/** For a job that was started somewhere else. */
const idleMilliseconds = 10_000;
/** A page then opens without an answer, such as while Fleet restarts. */
const longestWaitMilliseconds = 1000;

export const fetchJobProgress = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => readJobProgress(getDatabase()));

/** Followed by every page. When a job or a step of one has ended, everything that was read before is old. */
export const jobProgressQuery = (queryClient: QueryClient) =>
  queryOptions({
    queryKey: jobProgressKey,
    queryFn: async () => {
      const before = queryClient.getQueryData<JobProgress>(jobProgressKey);
      const progress = await fetchJobProgress();
      if (before && before.lastEnd !== progress.lastEnd) markAsOld(queryClient);
      return progress;
    },
    refetchInterval: ({ state }) => (state.data?.hasUnfinished ? followMilliseconds : idleMilliseconds),
  });

/** For a page that opens. Asks once more while a job waits or runs, because one of its steps may have ended just now. */
export async function removeOldData(queryClient: QueryClient) {
  if (queryClient.getQueryData<JobProgress>(jobProgressKey)?.hasUnfinished) {
    const answered = queryClient.refetchQueries({ queryKey: jobProgressKey });
    await Promise.race([answered, new Promise((resolve) => setTimeout(resolve, longestWaitMilliseconds))]);
  }
  removeUnusedOldData(queryClient);
}
