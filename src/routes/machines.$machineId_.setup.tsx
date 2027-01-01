import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link, notFound } from '@tanstack/react-router';
import { useState } from 'react';
import { SetUpMachine } from '../components/bootstrap/SetUpMachine';
import { MachineOfTexts } from '../components/common/LinkedText';
import { GuideLink } from '../components/guides/GuideLink';
import { setupLinkOf, type SetupScreen } from '../components/guides/guideLinks';
import { machineTitle } from '../components/machines/machineText';
import { rolesQuery } from '../functions/catalog';
import { machineAccessQuery, machineJobsQuery, setupPlanQuery } from '../functions/jobs';
import { machineQuery } from '../functions/machines';
import { idSchema } from '../shared';

export const Route = createFileRoute('/machines/$machineId_/setup')({
  loader: async ({ context: { queryClient }, params: { machineId } }) => {
    if (!idSchema.safeParse(machineId).success) throw notFound();
    const [machine] = await Promise.all([
      queryClient.query({ ...machineQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineAccessQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...setupPlanQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...machineJobsQuery(machineId), staleTime: Infinity }),
      queryClient.query({ ...rolesQuery(), staleTime: Infinity }),
    ]);
    if (!machine) throw notFound();
  },
  component: SetUp,
});

function SetUp() {
  const { machineId } = Route.useParams();
  const [screen, setScreen] = useState<SetupScreen>('connection');
  const { data: machine } = useSuspenseQuery(machineQuery(machineId));
  const { data: access } = useSuspenseQuery(machineAccessQuery(machineId));
  const { data: plan } = useSuspenseQuery(setupPlanQuery(machineId));
  const { data: roles } = useSuspenseQuery(rolesQuery());
  if (!machine || !access || !plan) return null;
  const mainRole = roles.find(({ id }) => id === machine.primaryRoleId);
  return (
    <PageContainer
      title={`Set up ${machineTitle(machine)}`}
      subTitle={machine.identifier}
      content={
        <div className="flex flex-wrap gap-x-4">
          <Link to="/machines/$machineId" params={{ machineId }}>
            Back to the machine
          </Link>
          <GuideLink
            to={setupLinkOf({
              hosting: machine.hosting,
              mainRoleCode: mainRole?.code,
              screen,
              hasHomeGateway: access.homeGateway !== null,
            })}
          >
            Guide for this setup
          </GuideLink>
        </div>
      }
    >
      <MachineOfTexts value={machine.id}>
        <SetUpMachine machine={machine} access={access} plan={plan} onScreen={setScreen} />
      </MachineOfTexts>
    </PageContainer>
  );
}
