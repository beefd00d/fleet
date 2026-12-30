import { createFileRoute } from '@tanstack/react-router';
import { checkHealth } from '../server/checkHealth';

export const Route = createFileRoute('/healthz')({
  server: { handlers: { GET: () => checkHealth() } },
});
