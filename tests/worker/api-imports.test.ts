// P10 guard: the API bundle has no `import.meta.env`, so nothing it imports may import the site's env readers.
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

describe('api import graph', () => {
  it('worker/server.ts never imports src/lib/portalView.ts or src/config/features.ts', async () => {
    const r = await build({
      entryPoints: ['worker/server.ts'], bundle: true, platform: 'node', format: 'esm', target: 'node22',
      write: false, metafile: true, outfile: 'dist-api/server.mjs', logLevel: 'silent',
    });
    const inputs = Object.keys(r.metafile.inputs);
    expect(inputs).toContain('worker/lib/jobs.ts');
    expect(inputs).toContain('src/lib/featureList.ts');
    // Task 5: the order routes and the pure modules they share with the browser are in the bundle.
    for (const f of ['worker/routes/orders.ts', 'worker/lib/orders.ts', 'worker/lib/pricing.ts', 'src/lib/spend.ts', 'src/lib/dollars.ts', 'src/lib/quoteView.ts']) expect(inputs).toContain(f);
    expect(inputs).not.toContain('src/lib/portalView.ts');
    expect(inputs).not.toContain('src/config/features.ts');
    // Nothing the bundle reads looks at import.meta.env.
    const out = r.outputFiles!.find((f) => f.path.endsWith('server.mjs'))!.text;
    expect(out).not.toMatch(/import\.meta\.env/);
  });
});
