import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import { createCache, extractStyle, StyleProvider } from '@ant-design/cssinjs';
import { defineHandlerCallback, renderSsrHtmlResponse, RouterServer } from '@tanstack/react-router/ssr/server';
import type { ReactNode } from 'react';
import { renderToPipeableStream } from 'react-dom/server';
import { buildMetaName } from '../shared';
import { buildId } from './buildId';
import { describeError, writeLog } from './log';

const endOfHead = '</head>';

/** By this a page notices that another build of Fleet answers. */
const buildMeta = `<meta name="${buildMetaName}" content="${buildId}"/>`;

/**
 * Renders the whole page before sending it, because antd's styles are only known at the end and belong in the head.
 * They come after the stylesheet, which sets the order of the CSS layers.
 */
export const renderPage = defineHandlerCallback(({ router, responseHeaders }) =>
  renderSsrHtmlResponse({
    router,
    responseHeaders,
    render: async () => {
      const cache = createCache();
      const html = await renderCompletely(
        <StyleProvider cache={cache}>
          <RouterServer router={router} />
        </StyleProvider>,
      );
      // A function, because `$` in a replacement text has a meaning.
      return html.replace(endOfHead, () => extractStyle(cache) + buildMeta + endOfHead);
    },
  }),
);

/**
 * `renderToString` would leave out every field of a form from Pro Components, because they load their code on first
 * use and it does not wait for that.
 */
const renderCompletely = (page: ReactNode): Promise<string> =>
  new Promise((resolve, reject) => {
    const stream = renderToPipeableStream(page, {
      // Otherwise React sends large parts at the end, and a script puts them in their place.
      progressiveChunkSize: Infinity,
      onAllReady: () => resolve(text(stream.pipe(new PassThrough()))),
      onShellError: reject,
      onError: (error) => writeLog('error', 'A part of a page failed', { error: describeError(error) }),
    });
  });
