import { theme, type ThemeConfig } from 'antd';
import type { ColorScheme } from './colorScheme';

/** On the `html` element, so that antd's variables, such as `--ant-color-primary`, reach every element. */
export const themeClassName = 'fleet-theme';

/** The only place where colors, spacing and fonts are set. Tailwind reads the result: see `styles.css`. */
export const themeFor = (colorScheme: ColorScheme): ThemeConfig => ({
  algorithm: colorScheme === 'dark' ? theme.darkAlgorithm : theme.defaultAlgorithm,
  cssVar: { prefix: 'ant', key: themeClassName },
  // The hash keeps two versions of antd on one page apart. There is one here, and it would hide the variables
  // from elements that are not antd's.
  hashed: false,
  token: {
    fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, 'Noto Sans', sans-serif",
    fontFamilyCode: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  },
});
