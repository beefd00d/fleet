import { createFileRoute } from '@tanstack/react-router';
import { ChecksPage } from '../components/checks/ChecksPage';
import { checksQuery } from '../functions/checks';

export const Route = createFileRoute('/checks')({
  loader: ({ context: { queryClient } }) => queryClient.query({ ...checksQuery(), staleTime: Infinity }),
  component: ChecksPage,
});
