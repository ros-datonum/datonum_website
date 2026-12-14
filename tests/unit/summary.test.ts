import { quote, leadSummary } from '../../src/lib/scanner/summary';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import type { ScanResult, Size } from '../../src/lib/scanner/scan';
import { load } from './helpers';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';

const P = DEFAULT_SETTINGS.prices;

const r = (size: Size | null, hotspots: number) => ({
  name: 'w.json',
  result: {
    aiRootNodes: size ? 1 : 0, sizePoints: 0, size, roots: [], notes: [],
    hotspots: Array.from({ length: hotspots }, () => ({ rule: 'large-model', node: 'n', effect: 'high', found: '', fix: '' })),
  } as ScanResult,
});

test('three workflows are charged their list prices', () => {
  const q = quote([r('M', 4), r('M', 4), r('S', 1)], 'USD', P);
  expect(q.total).toBe(690 + 690 + 199);
  expect(Object.keys(q).sort()).toEqual(['custom', 'lines', 'total']);
});
test('five S workflows total exactly 5 × 199', () => {
  const q = quote([r('S', 1), r('S', 1), r('S', 1), r('S', 1), r('S', 1)], 'USD', P);
  expect(q.total).toBe(5 * 199);
});
test('no AI nodes is free and not priced', () => expect(quote([r(null, 0)], 'USD', P).lines[0].price).toBeNull());
test('custom size flips the quote to custom', () => expect(quote([r('custom', 3)], 'USD', P).custom).toBe(true));
test('EUR and GBP lines use their own prices', () => {
  expect(quote([r('S', 1), r('M', 2), r('L', 3)], 'EUR', P).lines.map((l) => l.price)).toEqual([179, 639, 1549]);
  expect(quote([r('S', 1), r('M', 2), r('L', 3)], 'GBP', P).lines.map((l) => l.price)).toEqual([149, 529, 1299]);
});
test('EUR and GBP totals are the sum of list prices', () => {
  expect(quote([r('M', 4), r('M', 4), r('S', 1)], 'EUR', P).total).toBe(639 + 639 + 179);
  expect(quote([r('S', 1), r('S', 1), r('S', 1), r('S', 1), r('S', 1)], 'GBP', P).total).toBe(5 * 149);
});
test('unpriced lines add nothing to the total', () => {
  expect(quote([r('S', 1), r('S', 1), r(null, 0)], 'USD', P).total).toBe(398);
});
test('a workflow with AI nodes but no hotspots has nothing to fix', () => {
  const q = quote([r('M', 0), r('S', 1), r('S', 1), r('M', 2)], 'USD', P);
  expect(q.lines[0].price).toBeNull();
  expect(q.total).toBe(199 + 199 + 690);
});
test('a custom-size workflow with no hotspots does not flip the quote to custom', () =>
  expect(quote([r('custom', 0), r('S', 1)], 'USD', P).custom).toBe(false));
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

test('prices come from the settings passed in (plan 4, Task 2)', () => {
  const prices = structuredClone(P);
  prices.S.USD = 249;
  expect(quote([r('S', 1), r('M', 2)], 'USD', prices).lines.map((l) => l.price)).toEqual([249, 690]);
});
