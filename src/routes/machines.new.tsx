import { PageContainer } from '@ant-design/pro-components';
import { useSuspenseQuery } from '@tanstack/react-query';
import { createFileRoute, Link } from '@tanstack/react-router';
import { z } from 'zod';
import { GuideLink } from '../components/guides/GuideLink';
import { guideLinks } from '../components/guides/guideLinks';
import { AddMachine } from '../components/machines/AddMachine';
import { rolesQuery, suggestionsQuery } from '../functions/catalog';
import { fleetHostQuery } from '../functions/fleetHost';
import { locationsQuery } from '../functions/locationsQuery';
import { discoveredQuery } from '../functions/monitoring';
import { idSchema } from '../shared';

export const Route = createFileRoute('/machines/new')({
  // The device on the page Discovered that the new machine is.
  validateSearch: z.object({ discovered: idSchema.optional().catch(undefined) }),
  loaderDeps: ({ search: { discovered } }) => ({ discovered }),
  loader: ({ context: { queryClient }, deps: { discovered } }) =>
    Promise.all([
      discovered && queryClient.query({ ...discoveredQuery(), staleTime: Infinity }),
      queryClient.query({ ...fleetHostQuery(), staleTime: Infinity }),
      queryClient.query({ ...rolesQuery(), staleTime: Infinity }),
      queryClient.query({ ...locationsQuery(), staleTime: Infinity }),
      queryClient.query({ ...suggestionsQuery(), staleTime: Infinity }),
    ]),
  component: NewMachinePage,
});

function NewMachinePage() {
  const { discovered } = Route.useSearch();
  const {
    data: { central },
  } = useSuspenseQuery(fleetHostQuery());
  return (
    <PageContainer
      title="Add a machine"
      content={
        <div className="flex flex-wrap gap-x-4">
          {!central && <Link to="/machines/fleet-host">Register the Fleet host</Link>}
          <GuideLink to={guideLinks.addVps}>Guide to adding a VPS or dedicated server</GuideLink>
          <GuideLink to={guideLinks.addNode}>Guide to adding a Proxmox node</GuideLink>
        </div>
      }
    >
      <AddMachine discoveredId={discovered} />
    </PageContainer>
  );
}
