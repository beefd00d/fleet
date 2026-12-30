import { createCache, extractStyle, StyleProvider } from '@ant-design/cssinjs';
import { defineHandlerCallback, renderSsrHtmlResponse, RouterServer } from '@tanstack/react-router/ssr/server';
import { renderToString } from 'react-dom/server';

const endOfHead = '</head>';

/**
 * Renders the whole page before sending it, because antd's styles are only known at the end and belong in the head.
 * They come after the stylesheet, which sets the order of the CSS layers.
 */
export const renderPage = defineHandlerCallback(({ router, responseHeaders }) =>
  renderSsrHtmlResponse({
    router,
    responseHeaders,
    render: () => {
      const cache = createCache();
      const html = renderToString(
        <StyleProvider cache={cache}>
          <RouterServer router={router} />
        </StyleProvider>,
      );
      // A function, because `$` in a replacement text has a meaning.
      return html.replace(endOfHead, () => extractStyle(cache) + endOfHead);
    },
  }),
);
