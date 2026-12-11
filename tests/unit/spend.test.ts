// estimatedMonthlySpend (plan 3, Task 5): the dollar view's "before" figure, shared by the report page and serverQuote.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { estimatedMonthlySpend } from '../../src/lib/spend';
import * as dollars from '../../src/lib/dollars';
import * as portalView from '../../src/lib/portalView';
import { estimateCosts } from '../../src/lib/scanner/estimate';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import { load } from './helpers';

/** The figure exactly as src/islands/Report.ts computed it before Task 5 (its private monthlySpendUsd). */
function reportFigure(name: string, runs: number, model: string | null): number | null {
  const wf = load(name);
  const result = scanWorkflow(wf);
  const entry = { file: `${name}.json`, name: `${name}.json`, key: 'row-id', wf, result };
  if (result.hotspots.length === 0) return null;
  const est = estimateCosts(wf, dollars.withAgentModel(result, model), { runsPerMonth: runs });
  const dr = dollars.dollarRows(entry, est);
  return dr.priced > 0 ? dr.totalNow : null;
}

describe('estimatedMonthlySpend', () => {
  test("equals Report.ts's figure on demo-2 with 5,000 runs", () => {
    const wf = load('demo-2-before');
    const expected = reportFigure('demo-2-before', 5000, null);
    expect(expected).not.toBeNull();
    expect(expected!).toBeGreaterThan(0);
    expect(estimatedMonthlySpend(wf, scanWorkflow(wf), 5000, null)).toBe(expected);
  });

  test('follows the agent model entered in the dollar view', () => {
    const wf = load('demo-1-before');
    const result = scanWorkflow(wf);
    expect(estimatedMonthlySpend(wf, result, 43200, 'gpt-5-mini')).toBe(reportFigure('demo-1-before', 43200, 'gpt-5-mini'));
  });

  test('is linear in runs', () => {
    const wf = load('demo-2-before');
    const r = scanWorkflow(wf);
    expect(estimatedMonthlySpend(wf, r, 10_000, null)!).toBeCloseTo(2 * estimatedMonthlySpend(wf, r, 5000, null)!, 6);
  });

  test('null when runs are unknown, there are no hotspots, or nothing is priced', () => {
    const wf = load('demo-2-before');
    const result = scanWorkflow(wf);
    expect(estimatedMonthlySpend(wf, result, null, null)).toBeNull();
    const calm = load('demo-2-after');
    expect(estimatedMonthlySpend(calm, scanWorkflow(calm), 5000, null)).toBeNull();
    const unpriced = { ...result, roots: result.roots.map((r) => ({ ...r, model: 'no-such-model-anywhere' })) };
    expect(estimatedMonthlySpend(wf, unpriced, 5000, null)).toBeNull();
  });
});

describe('dollars.ts is the one dollarRows (P10)', () => {
  test('portalView re-exports dollarRows and withAgentModel from dollars.ts', () => {
    expect(portalView.dollarRows).toBe(dollars.dollarRows);
    expect(portalView.withAgentModel).toBe(dollars.withAgentModel);
  });

  test('dollars.ts, spend.ts and orderView.ts never import config/features or portalView', () => {
    for (const f of ['dollars.ts', 'spend.ts', 'orderView.ts']) {
      const text = readFileSync(join(__dirname, '..', '..', 'src', 'lib', f), 'utf8');
      expect(text, f).not.toMatch(/from\s+['"][^'"]*config\/features['"]/);
      expect(text, f).not.toMatch(/from\s+['"][^'"]*portalView['"]/);
      expect(text, f).not.toMatch(/import\.meta\.env/);
    }
  });
});
