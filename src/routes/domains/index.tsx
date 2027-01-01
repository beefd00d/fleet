import { createFileRoute } from '@tanstack/react-router';
import { domainSearchSchema, joinDomains, parseDomains } from '../../components/domains/domainSearch';
import { DomainsPage } from '../../components/domains/DomainsPage';
import { domainsQuery, outdatedRecordsQuery } from '../../functions/domains';

export const Route = createFileRoute('/domains/')({
  validateSearch: domainSearchSchema,
  loader: ({ context: { queryClient } }) =>
    Promise.all([
      queryClient.query({ ...domainsQuery(), staleTime: Infinity }),
      queryClient.query({ ...outdatedRecordsQuery(), staleTime: Infinity }),
    ]),
  component: Domains,
});

function Domains() {
  const { tab = 'names', domains } = Route.useSearch();
  const navigate = Route.useNavigate();
  const show = (changed: { tab?: typeof tab; domains?: string | undefined }) =>
    void navigate({ search: (present) => ({ ...present, ...changed }), replace: true, resetScroll: false });
  return (
    <DomainsPage
      tab={tab}
      onTab={(chosen) => show({ tab: chosen })}
      chosenNames={parseDomains(domains)}
      onChoose={(names) => show({ domains: joinDomains(names) })}
    />
  );
}
