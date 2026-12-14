import { describe, expect, test } from 'vitest';
import { dollarRows, paybackSentence, paybackText, withAgentModel } from '../../src/lib/portalView';
import { estimateCosts } from '../../src/lib/scanner/estimate';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import { workflowKey } from '../../src/lib/scanner/parse';
import { load } from './helpers';

const entry = (name: string) => {
  const wf = load(name);
  return { file: `${name}.json`, name, key: workflowKey(wf), wf, result: scanWorkflow(wf) };
};

describe('paybackText', () => {
  test('weeks up to 12 weeks, rounded', () => {
    expect(paybackText(690, 750)).toBe('about 4 weeks');
    expect(paybackText(199, 1000)).toBe('about 1 week');
  });
  test('months beyond 12 weeks, rounded', () => {
    expect(paybackText(690, 37)).toBe('about 19 months');
    expect(paybackText(690, 230)).toBe('about 3 months');
  });
  test('longer than 24 months is omitted (Ruling Z)', () => {
    expect(paybackText(690, 690 / 24)).toBe('about 24 months');
    expect(paybackText(690, 28)).toBeNull(); // 24.6 months
    expect(paybackSentence(690, 28)).toBeNull();
    expect(paybackText(690, 5)).toBeNull();
  });
  test('null without a saving', () => {
    expect(paybackText(690, 0)).toBeNull();
    expect(paybackText(690, -5)).toBeNull();
  });
  test('the sentence', () => {
    expect(paybackSentence(690, 750)).toBe('The fix costs $690, so it would pay back in about 4 weeks at this volume.');
    expect(paybackSentence(690, 0)).toBeNull();
  });
});

describe('dollarRows', () => {
  const e = entry('demo-1-before');
  const est = estimateCosts(e.wf, e.result, { runsPerMonth: 43200 });

  test('one row per hotspot with titles from the cards; totals add up and saving is now minus after', () => {
    const d = dollarRows(e, est);
    expect(d.rows).toHaveLength(e.result.hotspots.length);
    expect(d.rows[0]!.title).toMatch(/^1\. /);
    const priced = d.rows.filter((r) => r.now !== null);
    expect(priced.length).toBeGreaterThan(0);
    expect(d.totalNow).toBeCloseTo(priced.reduce((a, r) => a + r.now!, 0), 5);
    expect(d.totalAfter).toBeCloseTo(priced.reduce((a, r) => a + r.after!, 0), 5);
    expect(d.saved).toBeCloseTo(d.totalNow - d.totalAfter, 5);
    expect(d.totalNow).toBeCloseTo(est.nodes.reduce((a, n) => a + (n.nowPerMonth ?? 0), 0), 1);
    for (const r of d.rows) expect(r.change).not.toBe('');
  });

  test('estimated counts hotspots the estimate could price, even when they save nothing; unpriced ones do not (Ruling AA)', () => {
    expect(dollarRows(e, est).estimated).toBeGreaterThan(0);
    const unpriced = dollarRows(e, { ...est, nodes: est.nodes.map((n) => ({ node: n.node, missing: 'model price' })) });
    expect(unpriced).toMatchObject({ priced: 0, estimated: 0 });
    const noSaving = dollarRows(e, { ...est, nodes: est.nodes.map((n) => ({ ...n, hotspots: n.hotspots?.map((h) => ({ ...h, savePerMonth: 0 })) })) });
    expect(noSaving.priced).toBe(0);
    expect(noSaving.estimated).toBeGreaterThan(0);
  });

  test('a hotspot with no dollar figure has null now and after', () => {
    const d = dollarRows(e, { ...est, nodes: est.nodes.map((n) => ({ ...n, nowPerMonth: undefined, afterPerMonth: undefined, missing: 'model price' })) });
    expect(d.rows.every((r) => r.now === null && r.after === null)).toBe(true);
    expect(d.saved).toBe(0);
  });
});

describe('withAgentModel', () => {
  test('replaces the model of agent roots only', () => {
    const e = entry('demo-1-before');
    const res = withAgentModel(e.result, 'gpt-5-mini');
    for (const r of res.roots) if (/agent/i.test(r.type)) expect(r.model).toBe('gpt-5-mini');
    expect(withAgentModel(e.result, null)).toBe(e.result);
  });
});

import { REPORT, longDate, parseRuns } from '../../src/lib/portalView';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
describe('report helpers', () => {
  test('parseRuns', () => {
    expect(parseRuns('43,200')).toBe(43200);
    expect(parseRuns('43 200')).toBe(43200);
    for (const bad of ['', '0', '1.5', 'abc', '10000001', '-4']) expect(parseRuns(bad), bad).toBeNull();
    expect(parseRuns('10,000,000')).toBe(10_000_000);
  });
  test('longDate and fix card terms', () => {
    expect(longDate(Date.UTC(2026, 11, 4))).toBe('4 Dec 2026');
    expect(REPORT.terms('10')).toBe('One-time, ex. VAT. Delivery in 10 working days.');
    expect(REPORT.includes(4, DEFAULT_SETTINGS)[0]).toBe('All 4 hotspots fixed in a copy');
    expect(REPORT.includes(4, { inputs: { min: 5, max: 15, maxFileMb: 8 } })[1]).toBe('Tested on 5–15 of your past inputs');
    expect(REPORT.guarantee({ guarantee: { days: 60, minSpend: { S: 300, M: 1000, L: null } } })).toBe('60-day payback guarantee');
  });
});
