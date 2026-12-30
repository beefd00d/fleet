import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { SetUpMachine } from '../components/bootstrap/SetUpMachine';
import { machineTitle } from '../components/machines/machineText';
import { rolesQuery } from '../functions/catalog';
import { machineAccessQuery, machineJobsQuery, setupPlanQuery } from '../functions/jobs';
import { machineQuery } from '../functions/machines';
import { idSchema } from '../shared';

export const Route = createFileRoute('/machines/$machineId_/setup')({
  loader: async ({ context: { queryClient }, params: { machineId } }) => {
    if (!idSchema.safeParse(machineId).success) throw notFound();
    const [machine] = await Promise.all([
      queryClient.query({ ...machineQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...machineAccessQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...setupPlanQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...machineJobsQuery(machineId), staleTime: 'static' }),
      queryClient.query({ ...rolesQuery(), staleTime: 'static' }),
    ]);
    if (!machine) throw notFound();
  },
  component: SetUp,
});

function SetUp() {
  const { machineId } = Route.useParams();
  const { data: machine } = useSuspenseQuery(machineQuery(machineId));
  const { data: access } = useSuspenseQuery(machineAccessQuery(machineId));
  const { data: plan } = useSuspenseQuery(setupPlanQuery(machineId));
  if (!machine || !access || !plan) return null;
  return (
    <PageContainer
      title={`Set up ${machineTitle(machine)}`}
      subTitle={machine.identifier}
      content={
        <Link to="/machines/$machineId" params={{ machineId }}>
          Back to the machine
        </Link>
      }
    >
      <SetUpMachine machine={machine} access={access} plan={plan} />
    </PageContainer>
  );
}
