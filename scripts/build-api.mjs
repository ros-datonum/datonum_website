// Bundles the API server into dist-api/server.mjs (ESM, Node 22) with its schema files in dist-api/migrations/.
// Nothing is left external: hono, postgres, croner and @hono/node-server are bundled, so the image needs no node_modules.
import { build } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';

await rm('dist-api', { recursive: true, force: true });
await build({
  entryPoints: ['worker/server.ts'],
  outfile: 'dist-api/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  // Lets any CommonJS code inside a bundled dependency call require().
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
  logLevel: 'info',
});
await mkdir('dist-api/migrations', { recursive: true });
await cp('worker/db/pg', 'dist-api/migrations', { recursive: true });
