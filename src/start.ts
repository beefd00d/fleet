import { createStart } from '@tanstack/react-start';
import { crossSiteMiddleware, signInMiddleware } from './middleware/signIn';

/** Global, so that a new page, server function or route is protected without doing anything. Never remove one. */
export const startInstance = createStart(() => ({
  requestMiddleware: [signInMiddleware, crossSiteMiddleware],
}));
