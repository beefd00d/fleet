import { createFileRoute } from '@tanstack/react-router';
import { DomainListPage } from '../../components/domains/DomainListPage';
import { domainsQuery } from '../../functions/domains';

export const Route = createFileRoute('/domains/')({
  loader: ({ context }) => context.queryClient.query({ ...domainsQuery(), staleTime: 'static' }),
  component: DomainListPage,
});
