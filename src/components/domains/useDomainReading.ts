import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { readDomainsNow } from '../../functions/domains';
import { jobQuery } from '../../functions/jobs';
import { useChange } from '../common/useChange';

/** Has the worker read the domains now, and loads the page again when it has. */
export function useDomainReading() {
  const queryClient = useQueryClient();
  const change = useChange();
  const [jobId, setJobId] = useState<string | null>(null);
  const { data: job } = useQuery({ ...jobQuery(jobId ?? ''), enabled: jobId !== null });
  const hasEnded = job?.isActive === false;
  useEffect(() => {
    if (hasEnded) void queryClient.invalidateQueries({ queryKey: ['domains'] });
  }, [hasEnded, queryClient]);
  return {
    isReading: jobId !== null && !hasEnded,
    /** For a change that made the worker read. */
    follow: setJobId,
    read: async () => {
      const result = await change(() => readDomainsNow(), 'Fleet reads the domains now');
      if (result) setJobId(result.jobId);
    },
  };
}
