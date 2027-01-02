import { PageContainer } from '@ant-design/pro-components';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { createFileRoute, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { describeFailure } from '../../components/connection/connection';
import { DiagnosticsPage } from '../../components/diagnostics/DiagnosticsPage';
import {
  diagnosticsSearchSchema,
  toRequest,
  type DiagnosticsSearch,
} from '../../components/diagnostics/diagnosticsSearch';
import { useToast } from '../../components/notifications/useToast';
import {
  diagnosticsQuery,
  diagnosticsSetupQuery,
  runningAtOnceQuery,
  workTimesQuery,
} from '../../functions/diagnostics';

const readNumbers = (queryClient: QueryClient, search: DiagnosticsSearch) =>
  Promise.all([
    queryClient.query({ ...diagnosticsSetupQuery(), staleTime: Infinity }),
    queryClient.query({ ...diagnosticsQuery(toRequest(search)), staleTime: Infinity }),
    queryClient.query({ ...workTimesQuery(toRequest(search)), staleTime: Infinity }),
    queryClient.query({ ...runningAtOnceQuery(toRequest(search)), staleTime: Infinity }),
  ]);

export const Route = createFileRoute('/settings/diagnostics')({
  validateSearch: diagnosticsSearchSchema,
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps }) => readNumbers(queryClient, deps),
  component: Diagnostics,
});

function Diagnostics() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [next, setNext] = useState<DiagnosticsSearch | null>(null);
  const lastChoice = useRef<DiagnosticsSearch | null>(null);
  useEffect(
    () =>
      // This page stays until the next one is read, and an answer that comes meanwhile must not bring the owner back.
      router.subscribe('onBeforeNavigate', ({ pathChanged }) => {
        if (!pathChanged) return;
        lastChoice.current = null;
        setNext(null);
      }),
    [router],
  );
  // Read before the address changes. The loader alone would replace the page with the problem, and the old numbers would be gone.
  const show = async (changed: DiagnosticsSearch) => {
    const chosen = { ...search, ...lastChoice.current, ...changed };
    lastChoice.current = chosen;
    setNext(chosen);
    const problem = await readNumbers(queryClient, chosen).then(() => null, describeFailure);
    if (lastChoice.current !== chosen) return;
    if (problem === null) await navigate({ search: chosen, replace: true, resetScroll: false });
    else toast.error(problem);
    if (lastChoice.current !== chosen) return;
    lastChoice.current = null;
    setNext(null);
  };
  return (
    <PageContainer title="Diagnostics">
      <DiagnosticsPage search={search} next={next} onSearch={(changed) => void show(changed)} />
    </PageContainer>
  );
}
