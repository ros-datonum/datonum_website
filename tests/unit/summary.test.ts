import { quote, leadSummary } from '../../src/lib/scanner/summary';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import type { ScanResult, Size } from '../../src/lib/scanner/scan';
import { load } from './helpers';

const r = (size: Size | null, hotspots: number) => ({
  name: 'w.json',
  result: {
    aiRootNodes: size ? 1 : 0, sizePoints: 0, size, roots: [], notes: [],
    hotspots: Array.from({ length: hotspots }, () => ({ rule: 'large-model', node: 'n', effect: 'high', found: '', fix: '' })),
  } as ScanResult,
});

test('three workflows get 10% off', () => {
  const q = quote([r('M', 4), r('M', 4), r('S', 1)], 'USD');
  expect(q.subtotal).toBe(1579); expect(q.discountPct).toBe(10); expect(q.total).toBe(1421);
});
test('five priced workflows get 15% off', () => {
  const q = quote([r('S', 1), r('S', 1), r('S', 1), r('S', 1), r('S', 1)], 'USD');
  expect(q.discountPct).toBe(15); expect(q.total).toBe(846);
});
test('no AI nodes is free and not priced', () => expect(quote([r(null, 0)], 'USD').lines[0].price).toBeNull());
test('custom size flips the quote to custom', () => expect(quote([r('custom', 3)], 'USD').custom).toBe(true));
test('EUR and GBP lines use their own prices', () => {
  expect(quote([r('S', 1), r('M', 2), r('L', 3)], 'EUR').lines.map((l) => l.price)).toEqual([179, 639, 1549]);
  expect(quote([r('S', 1), r('M', 2), r('L', 3)], 'GBP').lines.map((l) => l.price)).toEqual([149, 529, 1299]);
});
test('the volume discount applies in EUR and GBP', () => {
  const eur = quote([r('M', 4), r('M', 4), r('S', 1)], 'EUR');
  expect(eur.subtotal).toBe(1457); expect(eur.discountPct).toBe(10); expect(eur.total).toBe(1311);
  const gbp = quote([r('S', 1), r('S', 1), r('S', 1), r('S', 1), r('S', 1)], 'GBP');
  expect(gbp.subtotal).toBe(745); expect(gbp.discountPct).toBe(15); expect(gbp.total).toBe(633);
});
test('unpriced lines do not count toward the discount', () => {
  const q = quote([r('S', 1), r('S', 1), r(null, 0)], 'USD');
  expect(q.discountPct).toBe(0); expect(q.total).toBe(398);
});
test('a workflow with AI nodes but no hotspots has nothing to fix', () => {
  const q = quote([r('M', 0), r('S', 1), r('S', 1), r('M', 2)], 'USD');
  expect(q.lines[0].price).toBeNull();
  expect(q.subtotal).toBe(199 + 199 + 690);
  expect(q.discountPct).toBe(10); // three priced lines, not four
  expect(q.total).toBe(Math.round((199 + 199 + 690) * 0.9));
});
test('two priced lines plus a no-hotspot line get no discount', () => {
  const q = quote([r('S', 1), r('S', 1), r('L', 0)], 'USD');
  expect(q.discountPct).toBe(0); expect(q.total).toBe(398);
});
test('a custom-size workflow with no hotspots does not flip the quote to custom', () =>
  expect(quote([r('custom', 0), r('S', 1)], 'USD').custom).toBe(false));
test('lead summary carries no node names or prompts', () => {
  const s = JSON.stringify(leadSummary([{ name: 'support-inbox.json', result: scanWorkflow(load('demo-1-before')) }]));
  expect(s).not.toMatch(/Triage agent|Northwind|lookup_customer|support-inbox/);
});
test('lead summary shape', () => {
  const m = r('M', 1); m.result.sizePoints = 4;
  const s = leadSummary([m, r(null, 0)]);
  expect(s).toEqual({ workflows: 2, aiNodes: 4, sizes: 'M,none', rules: 'large-model' });
});
test('lead summary counts AI nodes the way the size does, not AI steps', () => {
  const result = scanWorkflow(load('demo-1-before'));
  expect(result.aiRootNodes).toBe(1);
  expect(result.sizePoints).toBe(3);
  expect(leadSummary([{ name: 'w.json', result }]).aiNodes).toBe(3);
});
test('the discount is rounded in whole-number arithmetic (half up)', () => {
  // 5 × M = 3450; 15% off is 2932.5, rounded to 2933.
  const q = quote([r('M', 1), r('M', 1), r('M', 1), r('M', 1), r('M', 1)], 'USD');
  expect(q.subtotal).toBe(3450); expect(q.total).toBe(2933);
});
