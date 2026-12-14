// P10 guard: the API bundle has no `import.meta.env`, so nothing it imports may import the site's env readers.
// Task 6: the bundle carries the Stripe SDK, and the SDK still works once bundled (webhooks.constructEvent, used by Task 7).
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { tempDir } from './env';

/** scripts/build-api.mjs's options. */
const API_BUILD = {
  bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'silent',
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
} as const;

describe('api import graph', () => {
  it('worker/server.ts never imports src/lib/portalView.ts, src/config/features.ts or src/config/siteSettings.ts', async () => {
    const r = await build({ ...API_BUILD, entryPoints: ['worker/server.ts'], write: false, metafile: true, outfile: 'dist-api/server.mjs' });
    const inputs = Object.keys(r.metafile.inputs);
    expect(inputs).toContain('worker/lib/jobs.ts');
    expect(inputs).toContain('src/lib/featureList.ts');
    // Task 5: the order routes and the pure modules they share with the browser are in the bundle.
    for (const f of ['worker/routes/orders.ts', 'worker/lib/orders.ts', 'worker/lib/pricing.ts', 'src/lib/spend.ts', 'src/lib/dollars.ts', 'src/lib/quoteView.ts']) expect(inputs).toContain(f);
    // Task 6: Stripe Checkout, with the SDK bundled (the image has no node_modules).
    expect(inputs).toContain('worker/lib/stripe.ts');
    expect(inputs.some((f) => /^node_modules\/stripe\/esm\/stripe\.esm\.node\.js$/.test(f))).toBe(true);
    expect(inputs).not.toContain('src/lib/portalView.ts');
    expect(inputs).not.toContain('src/config/features.ts');
    expect(inputs).not.toContain('src/config/siteSettings.ts');
    // Nothing the bundle reads looks at import.meta.env.
    const out = r.outputFiles!.find((f) => f.path.endsWith('server.mjs'))!.text;
    expect(out).not.toMatch(/import\.meta\.env/);
  });

  it('the bundled server carries a working Stripe SDK: webhooks.constructEvent verifies a signed payload and refuses a changed one', async () => {
    const dir = tempDir('datonum-bundle-');
    const outfile = join(dir, 'server.mjs');
    // The server entry as build:api bundles it, plus one export of the same (deduplicated) Stripe module.
    await build({
      ...API_BUILD, outfile, write: true,
      stdin: { contents: "import './worker/server.ts';\nexport { default as Stripe } from 'stripe';\n", resolveDir: process.cwd(), sourcefile: 'entry.ts', loader: 'ts' },
    });
    try {
      const { Stripe } = (await import(pathToFileURL(outfile).href)) as { Stripe: typeof import('stripe').default };
      const secret = 'whsec_bundle_test';
      const payload = JSON.stringify({ id: 'evt_1', object: 'event', type: 'checkout.session.completed', data: { object: { id: 'cs_1' } } });
      const header = Stripe.webhooks.generateTestHeaderString({ payload, secret });
      const event = Stripe.webhooks.constructEvent(payload, header, secret, 300);
      expect(event).toMatchObject({ id: 'evt_1', type: 'checkout.session.completed' });
      expect(() => Stripe.webhooks.constructEvent(payload.replace('"cs_1"', '"cs_2"'), header, secret, 300)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
