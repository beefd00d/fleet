import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute, useRouterState } from '@tanstack/react-router';
import { DiagnosticsPage } from '../../components/diagnostics/DiagnosticsPage';
import { diagnosticsSearchSchema, toRequest } from '../../components/diagnostics/diagnosticsSearch';
import {
  diagnosticsQuery,
  diagnosticsSetupQuery,
  runningAtOnceQuery,
  workTimesQuery,
} from '../../functions/diagnostics';

export const Route = createFileRoute('/settings/diagnostics')({
  validateSearch: diagnosticsSearchSchema,
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps }) =>
    Promise.all([
      queryClient.query({ ...diagnosticsSetupQuery(), staleTime: Infinity }),
      queryClient.query({ ...diagnosticsQuery(toRequest(deps)), staleTime: Infinity }),
      queryClient.query({ ...workTimesQuery(toRequest(deps)), staleTime: Infinity }),
      queryClient.query({ ...runningAtOnceQuery(toRequest(deps)), staleTime: Infinity }),
    ]),
  component: Diagnostics,
});

function Diagnostics() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  // While the router reads, it is at the new address and shows the old page.
  const next = useRouterState({
    select: ({ status, location, resolvedLocation }) =>
      status === 'pending' && location.pathname === resolvedLocation?.pathname
        ? diagnosticsSearchSchema.parse(location.search)
        : null,
    structuralSharing: true,
  });
  return (
    <PageContainer title="Diagnostics">
      <DiagnosticsPage
        search={search}
        next={next}
        onSearch={(changed) =>
          void navigate({ search: (present) => ({ ...present, ...changed }), replace: true, resetScroll: false })
        }
      />
    </PageContainer>
  );
}
