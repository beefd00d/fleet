import { createFileRoute, notFound } from '@tanstack/react-router';
import { DomainPage } from '../../components/domains/DomainPage';
import { domainQuery, outdatedRecordsQuery } from '../../functions/domains';
import { domainNameSchema } from '../../shared';

export const Route = createFileRoute('/domains/$name')({
  loader: async ({ context: { queryClient }, params: { name } }) => {
    if (!domainNameSchema.safeParse({ name }).success) throw notFound();
    const [domain] = await Promise.all([
      queryClient.query({ ...domainQuery(name), staleTime: 'static' }),
      queryClient.query({ ...outdatedRecordsQuery(), staleTime: 'static' }),
    ]);
    if (!domain) throw notFound();
  },
  component: Domain,
});

function Domain() {
  const { name } = Route.useParams();
  return <DomainPage key={name} name={name} />;
}
