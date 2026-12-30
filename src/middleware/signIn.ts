import { createCsrfMiddleware, createMiddleware } from '@tanstack/react-start';
import { getWebSettings } from '../server/settings';
import { writeLog } from '../server/log';
import { identifyRequest, pathsWithoutSignIn, refusalResponse } from '../server/signIn/identifyRequest';
import { peerAddressOf } from '../server/signIn/peerAddress';
import { getTrustedProxies } from '../server/signIn/trustedProxies';

const methodsWithoutChanges: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/** Runs before every page, server function, API route and stream. See `start.ts`. */
export const signInMiddleware = createMiddleware().server(({ next, request, pathname }) => {
  if (pathsWithoutSignIn.includes(pathname)) {
    return next();
  }
  const peerAddress = peerAddressOf(request);
  const identification = identifyRequest(
    { headers: request.headers, peerAddress },
    getWebSettings(),
    getTrustedProxies(),
  );
  if ('refused' in identification) {
    writeLog('warning', 'Refused a request', { reason: identification.refused, peerAddress, pathname });
    // Thrown, because the browser treats a returned response as the result of a server function.
    throw refusalResponse(identification.refused);
  }
  return next({ context: { user: identification.user } });
});

/** Refuses a change, and any call of a server function, that another site made the owner's browser send. */
export const crossSiteMiddleware = createCsrfMiddleware({
  filter: ({ handlerType, request }) => handlerType === 'serverFn' || !methodsWithoutChanges.includes(request.method),
});
