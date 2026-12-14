// Class-A facts in the browser (docs/data-catalogue.md A to C). features.ts is loaded with a dynamic import() after the scan
// result is on screen, so the first paint does not pay for it. The facts hold numbers and allowlisted enums only; the raw export
// each one is computed from stays in memory just until then.
import type { Entry } from './scanView';
import { DEFAULT_SETTINGS } from './settings';

type Ctx = { source: 'anonymous' | 'upload'; page: 'home' | 'portal'; currency: 'USD' | 'EUR' | 'GBP' };

/** Computes `entry.facts` for every entry that still holds its raw export, then lets go of the raw export, also when the chunk fails to load. Never throws. */
export async function attachFacts(entries: readonly Entry[], ctx: Ctx): Promise<void> {
  const todo = entries.filter((e) => e.raw && !e.facts);
  if (!todo.length) return;
  try {
    const [{ extractFeatures }, { PRICES_V }, { SCANNER_V }] = await Promise.all([
      import('./scanner/features'), import('./scanner/prices'), import('./scanner/scan'),
    ]);
    for (const e of todo) {
      try {
        // The build's prices for the payback figure (plan 4, Task 4 swaps in SITE_SETTINGS).
        e.facts = extractFeatures(e.raw!, e.result, { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices, ...ctx });
      } catch { /* no facts for this one: the scan and the save do not depend on them */ }
      delete e.raw;
    }
  } catch {
    /* the chunk did not load (offline): same, and the raw exports still go */
    for (const e of todo) delete e.raw;
  }
}
