import { PageContainer } from '@ant-design/pro-components';
import { createFileRoute } from '@tanstack/react-router';
import { BenchmarkSettingsForm } from '../../components/benchmarks/BenchmarkSettingsForm';
import { benchmarkSettingsQuery } from '../../functions/benchmarks';

export const Route = createFileRoute('/settings/benchmarks')({
  loader: ({ context }) => context.queryClient.query({ ...benchmarkSettingsQuery(), staleTime: 'static' }),
  component: () => (
    <PageContainer
      title="Benchmarks"
      content="The network test of every benchmark. Its servers belong to other people."
    >
      <BenchmarkSettingsForm />
    </PageContainer>
  ),
});
