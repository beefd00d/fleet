import { randomUUID } from 'node:crypto';
import tailwindcss from '@tailwindcss/vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { webSocketFileIn } from './src/server/settings';
import { listenForWorker } from './src/web/listenForWorker';

// Installed in the images. Everything else is bundled, so `package.json` lists it as a development dependency.
const installedPackages = ['better-sqlite3'];

export default defineConfig({
  plugins: [
    tailwindcss(),
    tanstackStart({
      importProtection: {
        // Also stops `pnpm dev`, where the default only warns.
        behavior: 'error',
        client: { files: ['**/src/server/**', '**/src/web/**', '**/src/worker/**'] },
      },
    }),
    react(),
    {
      // `src/web/main.ts` does this, and `pnpm dev` runs without it.
      name: 'listen-for-worker',
      configureServer: ({ middlewares, httpServer }) => {
        const { FLEET_SOCKET_DIRECTORY: directory } = process.env;
        // Not before, so that a second one, which finds the port taken, leaves the file of the first alone.
        if (!directory) return;
        httpServer?.once('listening', () => {
          const stop = listenForWorker(middlewares, webSocketFileIn(directory));
          httpServer.once('close', stop);
        });
      },
    },
  ],
  resolve: {
    // For Node this package offers a wrapper around CommonJS that loses its named exports when Vite prepares it.
    alias: [{ find: /^@ant-design\/icons$/, replacement: '@ant-design/icons/es' }],
  },
  environments: {
    ssr: {
      // Not for the browser files: their names would then change with each build, although their content did not.
      define: { fleetBuildId: JSON.stringify(randomUUID()) },
      // Also in `pnpm dev`. Left to Node, some packages around Ant Design load as CommonJS and others as ES modules,
      // and pages then fail to render on the server.
      resolve: { external: installedPackages, noExternal: true },
      optimizeDeps: { noDiscovery: false },
    },
  },
});
