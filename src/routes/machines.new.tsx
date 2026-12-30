import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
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
    <PageContainer title="Add a machine">
      <AddMachine />
    </PageContainer>
  ),
});
