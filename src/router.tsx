import { QueryClient } from '@tanstack/react-query';
import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { ErrorPage, NotFoundPage } from './components/ErrorPages';
import { removeUnusedDuringJob } from './functions/jobProgress';
import { routeTree } from './routeTree.gen';

export interface RouterContext {
  queryClient: QueryClient;
}

export function getRouter() {
  const queryClient = new QueryClient({
    // Fleet can answer over Tailscale while the browser believes that it is offline. A query would then wait for ever.
    defaultOptions: { queries: { networkMode: 'always' } },
  });
  const router = createRouter({
    routeTree,
    context: { queryClient },
    scrollRestoration: true,
    defaultPreload: 'intent',
    // Query decides whether data is still fresh, so the router must not keep its own copy.
    defaultPreloadStaleTime: 0,
    defaultErrorComponent: ErrorPage,
    defaultNotFoundComponent: NotFoundPage,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });
  router.subscribe('onBeforeNavigate', ({ fromLocation, pathChanged }) => {
    // The first page has just been read by the server.
    if (fromLocation && pathChanged) removeUnusedDuringJob(queryClient);
  });
  return router;
}
