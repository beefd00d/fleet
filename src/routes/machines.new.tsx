import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { GuideLink } from '../components/guides/GuideLink';
import { guideLinks } from '../components/guides/guideLinks';
import { AddMachine } from '../components/machines/AddMachine';
import { rolesQuery, suggestionsQuery } from '../functions/catalog';
import { locationsQuery } from '../functions/locationsQuery';

export const Route = createFileRoute('/machines/new')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...rolesQuery(), staleTime: 'static' }),
      queryClient.query({ ...locationsQuery(), staleTime: 'static' }),
      queryClient.query({ ...suggestionsQuery(), staleTime: 'static' }),
    ]),
  component: () => (
    <PageContainer
      title="Add a machine"
      content={
        <div className="flex flex-wrap gap-x-4">
          <GuideLink to={guideLinks.addVps}>Guide for a VPS or a dedicated server</GuideLink>
          <GuideLink to={guideLinks.addNode}>Guide for a Proxmox node</GuideLink>
        </div>
      }
    >
      <AddMachine />
    </PageContainer>
  ),
});
