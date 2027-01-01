import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { jobProgressQuery } from '../../functions/jobProgress';
import { jobProgressKey } from '../../functions/oldData';

/** On every page. Shows nothing, and keeps what the page shows up to date with the jobs. */
export function JobFollower() {
  useQuery({ ...jobProgressQuery(useQueryClient()), notifyOnChangeProps: [] });
  return null;
}

/** For a page that follows a job itself, which may have been started elsewhere. `JobFollower` then does not wait for its turn. */
export function useNoticedJob(isUnfinished: boolean) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!isUnfinished) return undefined;
    const askNow = () => void queryClient.invalidateQueries({ queryKey: jobProgressKey });
    askNow();
    // When the job has ended, and when the page is left.
    return askNow;
  }, [isUnfinished, queryClient]);
}
