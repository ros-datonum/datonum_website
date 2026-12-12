// Report in dollars (board Portal-Report-Dollars): the per-hotspot dollar rows of the report page, and the "before" figure the
// order quote reads through src/lib/spend.ts. Pure (P10): no DOM, no import.meta, never config/features or portalView, so the
// API bundle can import it. portalView.ts re-exports both functions.
import { hotspotCards, type Entry } from './scanView';
import type { Estimate } from './scanner/estimate';
import type { ScanResult } from './scanner/scan';

export interface DollarRow { title: string; found: string; change: string; now: number | null; after: number | null }
/** `priced`: hotspots with a dollar figure. `estimated`: hotspots the estimate could price at all (a fix that saves nothing still counts). */
export interface Dollars { rows: DollarRow[]; totalNow: number; totalAfter: number; saved: number; priced: number; estimated: number }

/**
 * One row per hotspot, in card order. A node's monthly cost is shared between its hotspots in proportion to what each fix
 * saves, so the rows add up to the node's cost now and after all its fixes. A hotspot the estimate cannot price
 * (no model price, no run count, or a rule that needs execution data) has null `now` and `after`.
 */
export function dollarRows(entry: Entry, estimate: Estimate): Dollars {
  const cards = hotspotCards(entry);
  const hs = entry.result.hotspots;
  const figures = new Map<number, { now: number; after: number }>();
  const used = new Set<number>();
  let estimated = 0;
  for (const n of estimate.nodes) {
    if (n.nowPerMonth === undefined || n.afterPerMonth === undefined || !n.hotspots) continue;
    const mine = n.hotspots.map((h) => {
      const i = hs.findIndex((x, k) => !used.has(k) && x.rule === h.rule && x.node === h.node);
      if (i >= 0) used.add(i);
      return { i, save: h.savePerMonth };
    }).filter((h) => h.i >= 0);
    const sum = mine.reduce((a, h) => a + h.save, 0);
    estimated += n.hotspots.filter((h) => !h.needs).length;
    if (sum <= 0) continue;
    for (const h of mine) {
      if (h.save <= 0) continue;
      const now = (n.nowPerMonth * h.save) / sum;
      figures.set(h.i, { now, after: now - h.save });
    }
  }
  const rows = cards.map((c, i): DollarRow => {
    const f = figures.get(i);
    return { title: c.title, found: c.found, change: c.fix, now: f ? f.now : null, after: f ? f.after : null };
  });
  const totalNow = rows.reduce((a, r) => a + (r.now ?? 0), 0);
  const totalAfter = rows.reduce((a, r) => a + (r.after ?? 0), 0);
  return { rows, totalNow, totalAfter, saved: totalNow - totalAfter, priced: figures.size, estimated };
}

/** The scan with `model` as the model of its agent roots (the field "Agent model"); null keeps the workflow's own. */
export function withAgentModel(result: ScanResult, model: string | null): ScanResult {
  if (!model) return result;
  return { ...result, roots: result.roots.map((r) => (/agent/i.test(r.type) ? { ...r, model } : r)) };
}
