import { createStart } from '@tanstack/react-start';
import { fetchFromFleet } from './components/connection/connection';
import { crossSiteMiddleware, errorMiddleware, signInMiddleware } from './middleware/signIn';

/** Global, so that a new page, server function or route is protected without doing anything. Never remove one. */
export const startInstance = createStart(() => ({
  requestMiddleware: [signInMiddleware, crossSiteMiddleware],
  functionMiddleware: [errorMiddleware],
  // Only in the browser. The server calls its functions directly.
  serverFns: { fetch: fetchFromFleet },
}));
