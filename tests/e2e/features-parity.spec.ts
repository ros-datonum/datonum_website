// extractFeatures must give the same answer in the browser and in Node: the anonymous scan sends
// features computed in the page, and the API re-extracts from saved workflows.
//
// How: esbuild bundles the scanner modules (the same TypeScript the site ships) into one script,
// the script runs in Chrome on a page of the built site (a secure context, like production), and the
// result is compared with the same call made here in Node.
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';
import { expect, test } from '@playwright/test';
import { PRICES_V } from '../../src/lib/scanner/prices';
import { SCANNER_V, scanWorkflow } from '../../src/lib/scanner/scan';
import { classAFactsSchema, extractFeatures } from '../../src/lib/scanner/features';

const root = process.cwd(); // Playwright runs from the repo root
const FIXTURES = ['demo-1-before', 'demo-1-after', 'demo-2-before', 'demo-2-after', 'demo-3-before', 'demo-3-after',
  'ai-with-secrets', 'gemini-classifier', 'three-agents-l', 'rag-docs-agent', 'community-node'];
const CTX = { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, runsPerMonth: 12000, currency: 'USD' as const, page: 'home' as const, source: 'upload' as const };

test('features computed in Chrome equal those computed in Node, and pass the schema', async ({ page }) => {
  const bundle = await build({
    stdin: {
      contents: `import { scanWorkflow } from './src/lib/scanner/scan';
        import { extractFeatures, classAFactsSchema } from './src/lib/scanner/features';
        (globalThis as any).__features = { scanWorkflow, extractFeatures, classAFactsSchema };`,
      resolveDir: root, loader: 'ts', sourcefile: 'entry.ts',
    },
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
  });
  const workflows = Object.fromEntries(FIXTURES.map((f) => [f, JSON.parse(readFileSync(join(root, 'tests/fixtures', `${f}.json`), 'utf8'))]));

  await page.goto('/');
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  const inBrowser = await page.evaluate(({ workflows, ctx }) => {
    const m = (globalThis as any).__features;
    const out: Record<string, { facts: string; valid: boolean }> = {};
    for (const [name, wf] of Object.entries(workflows)) {
      const facts = m.extractFeatures(wf, m.scanWorkflow(wf), ctx);
      out[name] = { facts: JSON.stringify(facts), valid: m.classAFactsSchema.safeParse(JSON.parse(JSON.stringify(facts))).success };
    }
    return out;
  }, { workflows, ctx: CTX });

  for (const name of FIXTURES) {
    const wf = workflows[name];
    const inNode = extractFeatures(wf, scanWorkflow(wf), CTX);
    expect(inBrowser[name].valid, name).toBe(true);
    expect(JSON.parse(inBrowser[name].facts), name).toEqual(JSON.parse(JSON.stringify(inNode)));
    expect(classAFactsSchema.safeParse(inNode).success).toBe(true);
  }
});
