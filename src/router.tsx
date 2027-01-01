import { QueryClient } from '@tanstack/react-query';
import { createRouter } from '@tanstack/react-router';
import { setupRouterSsrQueryIntegration } from '@tanstack/react-router-ssr-query';
import { ErrorPage, NotFoundPage } from './components/ErrorPages';
import { noticeEnds } from './functions/jobProgress';
import { routeTree } from './routeTree.gen';

export interface RouterContext {
  queryClient: QueryClient;
  /** Resolves when it is known which of what was read before is old. */
  waitForEnds: () => Promise<void>;
}

export function getRouter() {
  const queryClient = new QueryClient({
    // Fleet can answer over Tailscale while the browser believes that it is offline. A query would then wait for ever.
    defaultOptions: { queries: { networkMode: 'always' } },
  });
  let noticingEnds = Promise.resolve();
  const router = createRouter({
    routeTree,
    context: { queryClient, waitForEnds: () => noticingEnds },
    scrollRestoration: true,
    defaultPreload: 'intent',
    // Query decides whether data is still fresh, so the router must not keep its own copy.
    defaultPreloadStaleTime: 0,
    // A page that was open before would otherwise show its old data at once, and a form would be filled from it for good.
    defaultStaleReloadMode: 'blocking',
    defaultErrorComponent: ErrorPage,
    defaultNotFoundComponent: NotFoundPage,
  });
  setupRouterSsrQueryIntegration({ router, queryClient });
  router.subscribe('onBeforeNavigate', ({ fromLocation, pathChanged }) => {
    // The first page has just been read by the server.
    if (fromLocation && pathChanged) noticingEnds = noticeEnds(queryClient);
  });
  return router;
}
