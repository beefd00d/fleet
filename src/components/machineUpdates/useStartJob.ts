import { useNavigate } from '@tanstack/react-router';
import { useState } from 'react';
import type { ChangeResult } from '../../shared';
import { useChange } from '../common/useChange';

/** Starts a job and opens its page. */
export function useStartJob() {
  const change = useChange();
  const navigate = useNavigate();
  const [isStarting, setIsStarting] = useState(false);
  const start = async (startNow: () => Promise<ChangeResult<{ jobId: string }>>) => {
    setIsStarting(true);
    const result = await change(startNow, 'The job is in the queue');
    setIsStarting(false);
    if (result) await navigate({ to: '/jobs/$jobId', params: { jobId: result.jobId } });
  };
  return { isStarting, start };
}
