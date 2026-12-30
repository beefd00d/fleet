import { createIsomorphicFn } from '@tanstack/react-start';
import { getCookie } from '@tanstack/react-start/server';
import { useEffect, useState } from 'react';

export type ColorScheme = 'light' | 'dark';

const colorSchemeCookie = 'fleet-color-scheme';
const darkQuery = '(prefers-color-scheme: dark)';
const oneYearInSeconds = 31_536_000;

const toColorScheme = (value: string | undefined): ColorScheme => (value === 'dark' ? 'dark' : 'light');

/** The scheme the page is rendered with. The server knows it only from the cookie. */
export const readColorScheme = createIsomorphicFn()
  .server((): ColorScheme => toColorScheme(getCookie(colorSchemeCookie)))
  .client((): ColorScheme => toColorScheme(document.documentElement.dataset.colorScheme));

/**
 * Runs before the page is painted. On the first visit, and after the system's scheme changed while Fleet was closed,
 * the server rendered the wrong one, so this saves the right one and loads again. It does not when cookies are off.
 */
export const colorSchemeScript = `(() => {
  const wanted = matchMedia('${darkQuery}').matches ? 'dark' : 'light';
  if (document.documentElement.dataset.colorScheme === wanted) return;
  const saved = '${colorSchemeCookie}=' + wanted;
  document.cookie = saved + '; path=/; max-age=${oneYearInSeconds}; samesite=strict';
  if (document.cookie.split('; ').includes(saved)) location.reload();
})();`;

/** Follows the system's scheme while the page is open. */
export function useColorScheme(initial: ColorScheme): ColorScheme {
  const [colorScheme, setColorScheme] = useState(initial);
  useEffect(() => {
    const query = matchMedia(darkQuery);
    const follow = () => {
      const wanted: ColorScheme = query.matches ? 'dark' : 'light';
      document.cookie = `${colorSchemeCookie}=${wanted}; path=/; max-age=${oneYearInSeconds}; samesite=strict`;
      setColorScheme(wanted);
    };
    follow();
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, []);
  return colorScheme;
}
