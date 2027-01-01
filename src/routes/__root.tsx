import { createRootRouteWithContext, HeadContent, Outlet, Scripts } from '@tanstack/react-router';
import { AppShell } from '../components/AppShell';
import { ConnectionNotice } from '../components/connection/ConnectionNotice';
import { DiskNotice } from '../components/disk/DiskNotice';
import { JobFollower } from '../components/jobs/JobFollower';
import { diskStateQuery } from '../functions/disk';
import { jobProgressQuery } from '../functions/jobProgress';
import type { RouterContext } from '../router';
import { colorSchemeScript, readColorScheme, useColorScheme } from '../theme/colorScheme';
import stylesheet from '../theme/styles.css?url';
import { themeClassName } from '../theme/theme';
import { ThemeProvider } from '../theme/ThemeProvider';

export const Route = createRootRouteWithContext<RouterContext>()({
  beforeLoad: async ({ context: { queryClient, waitForOldData }, preload }) => {
    // Before any loader, or a job that ends in between would go unnoticed. A page can be shown without it.
    await queryClient.query({ ...jobProgressQuery(queryClient), staleTime: 'static' }).catch(() => undefined);
    if (!preload) await waitForOldData();
    return { colorScheme: readColorScheme() };
  },
  loader: ({ context: { queryClient } }) => queryClient.query({ ...diskStateQuery(), staleTime: 'static' }),
  head: () => ({
    meta: [
      { charSet: 'utf-8' },
      { name: 'viewport', content: 'width=device-width, initial-scale=1' },
      { name: 'color-scheme', content: 'light dark' },
      { title: 'Fleet' },
    ],
    links: [{ rel: 'stylesheet', href: stylesheet }],
    scripts: [{ children: colorSchemeScript }],
  }),
  component: Root,
});

function Root() {
  const { colorScheme: renderedScheme } = Route.useRouteContext();
  const colorScheme = useColorScheme(renderedScheme);
  return (
    <html lang="en" className={themeClassName} data-color-scheme={colorScheme} style={{ colorScheme }}>
      <head>
        <HeadContent />
      </head>
      <body>
        <ThemeProvider colorScheme={colorScheme}>
          <ConnectionNotice />
          <JobFollower />
          <AppShell>
            <DiskNotice />
            <Outlet />
          </AppShell>
        </ThemeProvider>
        <Scripts />
      </body>
    </html>
  );
}
