import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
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
  return (
    <PageContainer title="Diagnostics">
      <DiagnosticsPage
        search={search}
        onSearch={(changed) =>
          void navigate({ search: (present) => ({ ...present, ...changed }), replace: true, resetScroll: false })
        }
      />
    </PageContainer>
  );
}
