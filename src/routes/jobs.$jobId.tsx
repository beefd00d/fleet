import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { Alert, Card } from 'antd';
import { jobQuery } from '../functions/jobs';
import { idSchema } from '../shared';

export const Route = createFileRoute('/jobs/$jobId')({
  loader: async ({ context: { queryClient }, params: { jobId } }) => {
    if (!idSchema.safeParse(jobId).success) throw notFound();
    if (!(await queryClient.query({ ...jobQuery(jobId), staleTime: 'static' }))) throw notFound();
  },
  component: JobStandIn,
});

/** Stands in for the real page of a job, which comes with the job engine. */
function JobStandIn() {
  const { jobId } = Route.useParams();
  const { data: job } = useSuspenseQuery(jobQuery(jobId));
  if (!job) return null;
  return (
    <PageContainer title={job.title} subTitle={job.machineName}>
      <Alert className="mb-4" type="info" showIcon title="This is a stand-in. Nothing runs on the machine." />
      <Card>
        <p>State: {job.state}</p>
        <ol>
          {job.steps.map(({ key, title, state, note }) => (
            <li key={key}>
              {title}: {state}
              {note && `. ${note}`}
            </li>
          ))}
        </ol>
        {job.machineId && (
          <Link to="/machines/$machineId" params={{ machineId: job.machineId }}>
            Back to the machine
          </Link>
        )}
      </Card>
    </PageContainer>
  );
}
