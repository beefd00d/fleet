import { isNotFound, isRedirect } from '@tanstack/react-router';
import { createCsrfMiddleware, createMiddleware } from '@tanstack/react-start';
import { isReadingFromCopy } from '../server/database';
import { isDiskFull } from '../server/disk';
import { getWebSettings } from '../server/settings';
import { describeError, writeLog } from '../server/log';
import { identifyRequest, needsSignIn, refusalResponse } from '../server/signIn/identifyRequest';
import { peerAddressOf } from '../server/signIn/peerAddress';
import { getTrustedProxies } from '../server/signIn/trustedProxies';
import { diskFullProblem } from '../shared';

const methodsWithoutChanges: readonly string[] = ['GET', 'HEAD', 'OPTIONS'];

/** Runs before every page, server function, API route and stream. See `start.ts`. */
export const signInMiddleware = createMiddleware().server(({ next, request, pathname }) => {
  if (!needsSignIn(request.method, pathname)) {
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

/** Keeps the reason of a failed server function in the log. The browser gets only a general message. */
export const errorMiddleware = createMiddleware({ type: 'function' }).server(async ({ next, serverFnMeta }) => {
  try {
    return await next();
  } catch (error) {
    // Not failures: this is how a server function sends the browser somewhere else.
    if (error instanceof Response || isRedirect(error) || isNotFound(error)) {
      throw error;
    }
    writeLog('error', 'A server function failed', { name: serverFnMeta.name, error: describeError(error) });
    // Without the cause, because the error is sent to the browser.
    // oxlint-disable-next-line preserve-caught-error
    throw new Error(
      isDiskFull(error) || isReadingFromCopy() ? diskFullProblem : 'Fleet could not do this. The reason is in its log.',
    );
  }
});
