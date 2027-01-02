import { theme, type ThemeConfig } from 'antd';
import type { ColorScheme } from './colorScheme';

/** On the `html` element, so that antd's variables, such as `--ant-color-primary`, reach every element. */
export const themeClassName = 'fleet-theme';

/** Where the colors of antd differ too little from what is behind them for ordinary text, which needs a contrast of 4.5. */
const readableColors: Readonly<Record<ColorScheme, NonNullable<ThemeConfig['token']>>> = {
  light: {
    colorPrimary: '#0958d9',
    colorPrimaryHover: '#1668dc',
    colorLink: '#0958d9',
    colorLinkHover: '#003eb3',
    colorTextDescription: 'rgba(0, 0, 0, 0.65)',
    colorTextTertiary: 'rgba(0, 0, 0, 0.65)',
    colorTextPlaceholder: 'rgba(0, 0, 0, 0.6)',
    colorError: '#cf1322',
    colorErrorHover: '#d9363e',
  },
  // antd makes the link and the error color darker than they are here.
  dark: {
    colorLink: '#69b1ff',
    colorLinkHover: '#69b1ff',
    colorLinkActive: '#69b1ff',
    colorTextDescription: 'rgba(255, 255, 255, 0.65)',
    colorTextTertiary: 'rgba(255, 255, 255, 0.65)',
    colorTextPlaceholder: 'rgba(255, 255, 255, 0.6)',
    colorError: '#ff7875',
    colorErrorHover: '#ff9c97',
    colorErrorActive: '#ff7875',
  },
};

/** In the dark a color that can be read as text is too light behind white text, so buttons and red entries of menus differ. */
const readableComponents: Readonly<Record<ColorScheme, NonNullable<ThemeConfig['components']>>> = {
  light: {},
  dark: {
    Button: {
      colorPrimaryHover: '#1554ad',
      defaultHoverColor: '#4096ff',
      defaultHoverBorderColor: '#4096ff',
      dangerColor: '#141414',
    },
    Badge: { colorError: '#c9302c' },
    Dropdown: { colorError: '#c9302c' },
    Menu: { subMenuItemSelectedColor: '#69b1ff' },
    Pagination: { itemActiveColor: '#69b1ff', itemActiveColorHover: '#69b1ff' },
    Radio: { buttonSolidCheckedHoverBg: '#1554ad' },
  },
};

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
    ...readableColors[colorScheme],
  },
  components: {
    // Closer than antd has them, so that the many tabs of a machine take fewer rows.
    Tabs: { itemSelectedColor: readableColors[colorScheme].colorLink, horizontalItemGutter: 20 },
    ...readableComponents[colorScheme],
  },
});
