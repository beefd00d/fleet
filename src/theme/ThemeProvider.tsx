import { LoadingOutlined } from '@ant-design/icons';
import { StyleProvider } from '@ant-design/cssinjs';
import { App, ConfigProvider } from 'antd';
import english from 'antd/locale/en_US';
import type { ReactNode } from 'react';
import type { ColorScheme } from './colorScheme';
import { themeFor } from './theme';

/**
 * An icon of our own is shown without antd's animation. antd removes its own icon only when the browser reports the end of
 * that animation. It may never do so when the loading was very short or the button was hidden. An invisible icon then stays
 * in the name of the button.
 */
const button = { loadingIcon: <LoadingOutlined /> };

export function ThemeProvider({ colorScheme, children }: { colorScheme: ColorScheme; children: ReactNode }) {
  return (
    <StyleProvider layer>
      {/* Pro Components fall back to Chinese without a language. */}
      <ConfigProvider theme={themeFor(colorScheme)} locale={english} button={button}>
        <App>{children}</App>
      </ConfigProvider>
    </StyleProvider>
  );
}
