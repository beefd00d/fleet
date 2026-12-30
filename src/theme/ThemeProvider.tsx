import { StyleProvider } from '@ant-design/cssinjs';
import { App, ConfigProvider } from 'antd';
import english from 'antd/locale/en_US';
import type { ReactNode } from 'react';
import type { ColorScheme } from './colorScheme';
import { themeFor } from './theme';

export function ThemeProvider({ colorScheme, children }: { colorScheme: ColorScheme; children: ReactNode }) {
  return (
    <StyleProvider layer>
      {/* Pro Components fall back to Chinese without a language. */}
      <ConfigProvider theme={themeFor(colorScheme)} locale={english}>
        <App>{children}</App>
      </ConfigProvider>
    </StyleProvider>
  );
}
