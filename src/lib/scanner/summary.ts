import { PRICES, DISCOUNTS } from '../../config/pricing';
import type { ScanResult } from './scan';

export type Currency = 'USD' | 'EUR' | 'GBP';
export interface QuoteLine { name: string; size: 'S' | 'M' | 'L' | 'custom' | null; hotspots: number; price: number | null }
export interface Quote { lines: QuoteLine[]; subtotal: number; discountPct: number; total: number; custom: boolean }
type Entry = { name: string; result: ScanResult };

export function quote(results: Entry[], currency: Currency): Quote {
  const lines: QuoteLine[] = results.map(({ name, result }) => {
    const size = result.size;
    const hotspots = result.hotspots.length;
    // No hotspot means nothing to fix: no price, and the line stays out of the total and the discount count.
    const price = hotspots > 0 && (size === 'S' || size === 'M' || size === 'L') ? PRICES[size][currency] : null;
    return { name, size, hotspots, price };
  });
  const priced = lines.filter((l) => l.price !== null);
  const subtotal = priced.reduce((s, l) => s + (l.price as number), 0);
  const discountPct = DISCOUNTS.reduce((p, d) => (priced.length >= d.from ? d.pct : p), 0);
  const total = Math.round((subtotal * (100 - discountPct)) / 100);
  return { lines, subtotal, discountPct, total, custom: lines.some((l) => l.size === 'custom' && l.hotspots > 0) };
}

/** The only scan data that leaves the page: no names, prompts, node names or file names. */
export function leadSummary(results: Entry[]): { workflows: number; aiNodes: number; sizes: string; rules: string } {
  const rules = [...new Set(results.flatMap((e) => e.result.hotspots.map((h) => h.rule)))].sort();
  return {
    workflows: results.length,
    // AI nodes as the size counts them (sizePoints), summed over the workflows: HubSpot scan_ai_nodes.
    aiNodes: results.reduce((s, e) => s + e.result.sizePoints, 0),
    sizes: results.map((e) => e.result.size ?? 'none').join(','),
    rules: rules.join(','),
  };
}
