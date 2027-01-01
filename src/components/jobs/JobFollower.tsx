import { useQuery, useQueryClient } from '@tanstack/react-query';
import { jobProgressQuery } from '../../functions/jobProgress';

/** On every page. Shows nothing, and keeps what the page shows up to date with the jobs. */
export function JobFollower() {
  useQuery({ ...jobProgressQuery(useQueryClient()), notifyOnChangeProps: [] });
  return null;
}
