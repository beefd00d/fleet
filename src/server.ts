import { createStartHandler } from '@tanstack/react-start/server';
import { createServerEntry } from '@tanstack/react-start/server-entry';
import { buildId } from './server/buildId';
import { renderPage } from './server/renderPage';
import { buildHeader } from './shared';

const answer = createStartHandler(renderPage);

export default createServerEntry({
  fetch: async (...request) => {
    const response = await answer(...request);
    // A copy, because the headers of a redirect cannot be changed.
    const headers = new Headers(response.headers);
    headers.set(buildHeader, buildId);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  },
});
