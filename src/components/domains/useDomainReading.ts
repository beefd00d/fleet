import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { readDomainsNow } from '../../functions/domains';
import { jobQuery } from '../../functions/jobs';
import { useChange } from '../common/useChange';

/** Has the worker read the domains now, and says while it does. */
export function useDomainReading() {
  const change = useChange();
  const [jobId, setJobId] = useState<string | null>(null);
  const { data: job } = useQuery({ ...jobQuery(jobId ?? ''), enabled: jobId !== null });
  const hasEnded = job?.isActive === false;
  return {
    isReading: jobId !== null && !hasEnded,
    /** For a change that made the worker read. */
    follow: setJobId,
    read: async () => {
      const result = await change(() => readDomainsNow(), 'Fleet is reading the domains');
      if (result) setJobId(result.jobId);
    },
  };
}
