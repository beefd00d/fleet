import { QueryClient } from '@tanstack/react-query';
import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { ErrorPage, NotFoundPage } from './components/ErrorPages';
import { removeOldData } from './functions/jobProgress';
import { routeTree } from './routeTree.gen';

export interface RouterContext {
  queryClient: QueryClient;
  /** Resolves when a page that opens may use what was read before. */
  waitForOldData: () => Promise<void>;
}

export function getRouter() {
  const queryClient = new QueryClient({
    // Fleet can answer over Tailscale while the browser believes that it is offline. A query would then wait for ever.
    defaultOptions: { queries: { networkMode: 'always' } },
  });
  let removingOldData = Promise.resolve();
  const router = createRouter({
    routeTree,
    context: { queryClient, waitForOldData: () => removingOldData },
    scrollRestoration: true,
    defaultPreload: 'intent',
    // Query decides whether data is still fresh, so the router must not keep its own copy.
    defaultPreloadStaleTime: 0,
    // A page that was open before would otherwise show at once, and be empty until what was removed is there again.
    defaultStaleReloadMode: 'blocking',
    defaultErrorComponent: ErrorPage,
    defaultNotFoundComponent: NotFoundPage,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });
  router.subscribe('onBeforeNavigate', ({ fromLocation, pathChanged }) => {
    // The first page has just been read by the server.
    if (fromLocation && pathChanged) removingOldData = removeOldData(queryClient);
  });
  return router;
}
