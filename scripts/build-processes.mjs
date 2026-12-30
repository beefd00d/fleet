import { build } from 'esbuild';

// The code that starts each process. Vite builds the pages: this builds what runs around them, and the worker.
const processes = {
  'web/main': 'src/web/main.ts',
  'web/database': 'src/web/database.ts',
  'worker/main': 'src/worker/main.ts',
};

await build({
  entryPoints: processes,
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  external: ['better-sqlite3'],
  // Some bundled packages still call `require`, which does not exist in an ES module.
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  logLevel: 'warning',
});
