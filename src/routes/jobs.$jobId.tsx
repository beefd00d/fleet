import { createFileRoute, notFound } from '@tanstack/react-router';
import { JobPage } from '../components/jobs/JobPage';
import { jobLogQuery, jobQuery } from '../functions/jobs';
import { idSchema } from '../shared';

export const Route = createFileRoute('/jobs/$jobId')({
  loader: async ({ context: { queryClient }, params: { jobId } }) => {
    if (!idSchema.safeParse(jobId).success) throw notFound();
    const [job] = await Promise.all([
      queryClient.query({ ...jobQuery(jobId), staleTime: Infinity }),
      queryClient.query({ ...jobLogQuery(jobId, queryClient), staleTime: Infinity }),
    ]);
    if (!job) throw notFound();
  },
  component: Job,
});

function Job() {
  const { jobId } = Route.useParams();
  // A page of its own for each job, so that nothing the owner opened stays open.
  return <JobPage key={jobId} jobId={jobId} />;
}
