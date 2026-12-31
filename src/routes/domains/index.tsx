import { createFileRoute } from '@tanstack/react-router';
import { DomainListPage } from '../../components/domains/DomainListPage';
import { domainsQuery, outdatedRecordsQuery } from '../../functions/domains';

export const Route = createFileRoute('/domains/')({
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...domainsQuery(), staleTime: 'static' }),
      queryClient.query({ ...outdatedRecordsQuery(), staleTime: 'static' }),
    ]),
  component: DomainListPage,
});
