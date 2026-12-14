import type { ScanResult } from './scan';
import type { PublicSettings } from '../settings';

export type Currency = 'USD' | 'EUR' | 'GBP';
export interface QuoteLine { name: string; size: 'S' | 'M' | 'L' | 'custom' | null; hotspots: number; price: number | null }
export interface Quote { lines: QuoteLine[]; total: number; custom: boolean }
type Entry = { name: string; result: ScanResult };

/** The fix prices of a scan in `currency`, from the list prices passed in (the settings' `prices`). */
export function quote(results: Entry[], currency: Currency, prices: PublicSettings['prices']): Quote {
  const lines: QuoteLine[] = results.map(({ name, result }) => {
    const size = result.size;
    const hotspots = result.hotspots.length;
    // No hotspot means nothing to fix: no price, and the line stays out of the total.
    const price = hotspots > 0 && (size === 'S' || size === 'M' || size === 'L') ? prices[size][currency] : null;
    return { name, size, hotspots, price };
  });
  const priced = lines.filter((l) => l.price !== null);
  const total = priced.reduce((s, l) => s + (l.price as number), 0);
  return { lines, total, custom: lines.some((l) => l.size === 'custom' && l.hotspots > 0) };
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
