import { Link } from '@tanstack/react-router';
import type { JobSummary } from '../../shared';
import { JobStateText } from './jobText';

/** The jobs of a machine, newest first. */
export function JobList({ jobs }: { jobs: JobSummary[] }) {
  if (jobs.length === 0) return <p>Fleet has not worked on this machine yet.</p>;
  return (
    <ul className="m-0 list-none p-0">
      {jobs.map(({ id, title, state, createdAt }) => (
        <li key={id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
          <Link to="/jobs/$jobId" params={{ jobId: id }}>
            {title}
          </Link>
          <JobStateText state={state} />
          <span className="text-text-secondary">{createdAt}</span>
        </li>
      ))}
    </ul>
  );
}
