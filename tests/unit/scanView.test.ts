import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseWorkflowFiles } from '../../src/lib/scanner/parse';
import { quote } from '../../src/lib/scanner/summary';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import {
  collect, countLine, discountNote, errorCopy, fileLine, hotspotCards, hotspotLabel, iconFor, initialState, kindOf, layoutMap, nextState,
  nodeList, reportNote, rowViews, showsCustom, skippedLine, totalLabel, workflowsScanned,
} from '../../src/lib/scanView';

const fx = (name: string) => {
  const text = readFileSync(`tests/fixtures/${name}`, 'utf8');
  return { name, text, bytes: text.length };
};
const parse = (...names: string[]) => parseWorkflowFiles(names.map(fx));

describe('nextState', () => {
  test('drag over idle and back', () => {
    const s = nextState(initialState, { type: 'drag-enter' });
    expect(s.phase).toBe('dragging');
    expect(nextState(s, { type: 'drag-leave' }).phase).toBe('idle');
  });
  test('drag over a result returns to the result', () => {
    const r = nextState(nextState(initialState, { type: 'start' }), { type: 'done', rows: 1, failed: 0 });
    expect(r.phase).toBe('result');
    const d = nextState(r, { type: 'drag-enter' });
    expect(d.phase).toBe('dragging');
    expect(nextState(d, { type: 'drag-leave' }).phase).toBe('result');
  });
  test('scan ends in result, error, or where it started when every file was a duplicate', () => {
    const scanning = nextState(initialState, { type: 'start' });
    expect(scanning.phase).toBe('scanning');
    expect(nextState(scanning, { type: 'done', rows: 2, failed: 1 }).phase).toBe('result');
    expect(nextState(scanning, { type: 'done', rows: 0, failed: 1 }).phase).toBe('error');
    const result = nextState(scanning, { type: 'done', rows: 1, failed: 0 });
    const again = nextState(result, { type: 'start' });
    expect(nextState(again, { type: 'done', rows: 1, failed: 0 }).phase).toBe('result');
    expect(nextState(nextState(initialState, { type: 'start' }), { type: 'done', rows: 0, failed: 0 }).phase).toBe('idle');
  });
  test('an error over an earlier result keeps the result', () => {
    const result = nextState(nextState(initialState, { type: 'start' }), { type: 'done', rows: 1, failed: 0 });
    expect(nextState(nextState(result, { type: 'start' }), { type: 'done', rows: 1, failed: 1 }).phase).toBe('result');
  });
  test('drag is ignored while scanning; reset goes to idle', () => {
    const scanning = nextState(initialState, { type: 'start' });
    expect(nextState(scanning, { type: 'drag-enter' }).phase).toBe('scanning');
    expect(nextState(scanning, { type: 'reset' })).toEqual(initialState);
  });
});

describe('collect', () => {
  test('drops duplicate files by key, in one batch and across batches', () => {
    const seen = new Set<string>();
    const a = collect(parse('demo-1-before.json', 'demo-1-before.json'), seen);
    expect(a.entries).toHaveLength(1);
    expect(a.files.map((f) => !!f.duplicate)).toEqual([false, true]);
    const b = collect(parse('demo-1-before.json', 'demo-3-before.json'), seen);
    expect(b.entries.map((e) => e.name)).toEqual(['demo-3-before.json']);
  });
  test('duplicates are dropped per workflow, not per file', () => {
    const flowA = JSON.stringify(JSON.parse(readFileSync('tests/fixtures/cli-export-array.json', 'utf8'))[0]);
    const seen = new Set<string>();
    const { entries, files } = collect([...parse('cli-export-array.json'), ...parseWorkflowFiles([{ name: 'flow-a.json', text: flowA, bytes: flowA.length }])], seen);
    expect(entries.map((e) => e.name)).toEqual(['Flow A', 'Flow B', 'Flow C']);
    expect(files[1]).toMatchObject({ name: 'flow-a.json', duplicate: true });
    expect(fileLine(files[1])).toBe('Already scanned.');
    // the other order: the single export first, then the array adds only B and C
    const again = collect([...parseWorkflowFiles([{ name: 'flow-a.json', text: flowA, bytes: flowA.length }]), ...parse('cli-export-array.json')], new Set());
    expect(again.entries.map((e) => e.name)).toEqual(['flow-a.json', 'Flow B', 'Flow C']);
  });
  test('demo-2 before and after are two rows', () => {
    expect(collect(parse('demo-2-before.json', 'demo-2-after.json'), new Set()).entries).toHaveLength(2);
  });
  test('duplicates count as scanned files', () => {
    const { files } = collect(parse('demo-1-before.json', 'demo-1-before.json', 'credentials.json'), new Set());
    expect(countLine(files)).toBe('2 of 3 files scanned');
  });
  test('malformed connections do not throw', () => {
    for (const connections of [{ a: null }, { a: { main: 'x' } }, { a: { main: [null, 'x', [null, 5, { node: 7 }]] } }, 'oops']) {
      const t = JSON.stringify({ nodes: [{ name: 'a', type: '@n8n/n8n-nodes-langchain.agent' }, { name: 'b', type: 'n8n-nodes-base.set' }], connections });
      const parsed = parseWorkflowFiles([{ name: 'm.json', text: t, bytes: t.length }]);
      const raw = (parsed[0] as any).workflows[0];
      expect(() => scanWorkflow(raw)).not.toThrow();
      expect(() => layoutMap(raw, new Set())).not.toThrow();
      const { entries, files } = collect(parsed, new Set());
      expect(entries).toHaveLength(1);
      expect(files[0].error).toBeUndefined();
    }
  });
  test('a workflow the scanner cannot handle becomes not-workflow instead of throwing', () => {
    const t = JSON.stringify({
      nodes: [
        { name: 'T', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: 5 } } },
        { name: 'M', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://api.openai.com/v1/chat/completions' } },
      ],
      connections: { T: { main: [[{ node: 'M', type: 'main', index: 0 }]] } },
    });
    const parsed = parseWorkflowFiles([{ name: 'odd.json', text: t, bytes: t.length }]);
    expect(() => scanWorkflow((parsed[0] as any).workflows[0])).toThrow(); // the case this guards against
    const { entries, files } = collect(parsed, new Set());
    expect(entries).toHaveLength(0);
    expect(files[0].error).toBe('not-workflow');
  });
  test('a multi-workflow file gives one row per workflow, named after the workflow', () => {
    const { entries } = collect(parse('cli-export-array.json'), new Set());
    expect(entries.map((e) => e.name)).toEqual(['Flow A', 'Flow B', 'Flow C']);
  });
  test('keeps only sanitized workflows', () => {
    const { entries } = collect(parse('with-secrets.json'), new Set());
    expect(JSON.stringify(entries[0].wf)).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
  });
  test('rejected files carry their error and do not count', () => {
    const { entries, files } = collect(parse('demo-1-before.json', 'credentials.json', 'broken.json'), new Set());
    expect(entries).toHaveLength(1);
    expect(files.map((f) => f.error ?? 'ok')).toEqual(['ok', 'not-workflow', 'not-json']);
    expect(countLine(files)).toBe('1 of 3 files scanned');
  });
});

describe('copy', () => {
  test('counts', () => {
    expect(hotspotLabel(1)).toBe('1 cost hotspot');
    expect(hotspotLabel(3)).toBe('3 cost hotspots');
    expect(workflowsScanned(1)).toBe('1 workflow scanned');
    expect(workflowsScanned(3)).toBe('3 workflows scanned');
    expect(totalLabel(3)).toBe('Total to fix all three');
    expect(totalLabel(1)).toBe('Total to fix it');
    expect(totalLabel(2)).toBe('Total to fix both');
    expect(totalLabel(12)).toBe('Total to fix all 12');
    expect(reportNote(3)).toBe('The full report covers all three workflows and comes to your email.');
    expect(reportNote(1)).toBe('The full report covers this workflow and comes to your email.');
    expect(discountNote(10)).toBe('[−10%, to confirm]');
  });
  test('errors, with the 5 MB limit filled in', () => {
    expect(errorCopy('not-workflow').title).toBe('This isn’t an n8n workflow file');
    expect(errorCopy('not-json').title).toBe('We couldn’t read this file');
    expect(errorCopy('too-large').text).toBe('The limit is 5 MB per file. Download one workflow at a time, without pinned data.');
    expect(skippedLine('not-workflow')).toBe('Not an n8n workflow file. Skipped.');
  });
});

describe('results', () => {
  test('kinds', () => {
    const k = (n: string) => kindOf(collect(parse(n), new Set()).entries[0].result);
    expect(k('demo-1-before.json')).toBe('hotspots');
    expect(k('with-secrets.json')).toBe('no-ai');
    expect(k('sub-workflow.json')).toBe('sub-workflow');
    expect(k('demo-1-after.json')).toBe('no-hotspots');
  });
  test('rows show hotspots, size and price', () => {
    const { entries } = collect(parse('demo-1-before.json', 'demo-3-before.json', 'with-secrets.json', 'demo-1-after.json'), new Set());
    const q = quote(entries.map((e) => ({ name: e.name, result: e.result })), 'USD');
    const rows = rowViews(entries, q, 'USD');
    expect(rows[0]).toMatchObject({ name: 'demo-1-before.json', nodes: '11 nodes', hotspots: '3 cost hotspots', size: 'M', price: '$690' });
    expect(rows[1]).toMatchObject({ hotspots: '1 cost hotspot', size: 'S', price: '$199' });
    expect(rows[2]).toMatchObject({ hotspots: 'No AI nodes', size: '—', price: '—', hot: false });
    expect(rows[3]).toMatchObject({ hotspots: 'No cost hotspots', size: 'S', price: '—', hot: false });
    expect(q.total).toBe(889);
  });
  test('custom path when a workflow is custom size or more than 10 workflows', () => {
    expect(showsCustom({ lines: [], subtotal: 0, discountPct: 0, total: 0, custom: true })).toBe(true);
    const line = { name: 'x', size: 'S' as const, hotspots: 0, price: 199 };
    expect(showsCustom({ lines: Array(11).fill(line), subtotal: 0, discountPct: 0, total: 0, custom: false })).toBe(true);
    expect(showsCustom({ lines: Array(10).fill(line), subtotal: 0, discountPct: 0, total: 0, custom: false })).toBe(false);
    const unpriced = { ...line, hotspots: 0, price: null };
    expect(showsCustom({ lines: [...Array(10).fill(line), unpriced, unpriced], subtotal: 0, discountPct: 0, total: 0, custom: false })).toBe(false);
  });
  test('node list marks hotspot nodes with their pattern, not the fix', () => {
    const [e] = collect(parse('demo-1-before.json'), new Set()).entries;
    const list = nodeList(e);
    const agent = list.find((n) => n.name === 'Triage agent')!;
    expect(agent.hot).toBe(true);
    expect(agent.note).toBe('Agent with many tools');
    expect(list.find((n) => n.name === 'Every 15 minutes')!.hot).toBe(false);
    expect(JSON.stringify(list)).not.toMatch(/small model such as|Tell the agent/);
  });
  test('hotspot cards carry node, found, why and what to change', () => {
    const [e] = collect(parse('demo-1-before.json'), new Set()).entries;
    const cards = hotspotCards(e);
    expect(cards).toHaveLength(3);
    expect(cards[0]).toMatchObject({ title: '1. OpenAI Chat Model (large)', effect: 'High effect on cost', found: 'openai/gpt-4.1 for a short fixed answer', why: 'A large model costs far more per call for a label a small model gets right.' });
    expect(cards.find((c) => c.title.endsWith('Triage agent') && c.effect.startsWith('Medium'))).toBeTruthy();
  });
  test('icons by node type', () => {
    expect(iconFor('n8n-nodes-base.scheduleTrigger')).toBe('clock');
    expect(iconFor('@n8n/n8n-nodes-langchain.agent')).toBe('brain');
    expect(iconFor('@n8n/n8n-nodes-langchain.toolCode')).toBe('wrench');
    expect(iconFor('@n8n/n8n-nodes-langchain.memoryBufferWindow')).toBe('chat');
    expect(iconFor('n8n-nodes-base.unknownThing')).toBe('file');
  });
});

describe('layoutMap', () => {
  test('main nodes left to right, sub-nodes under their root, tools grouped', () => {
    const [e] = collect(parse('demo-1-before.json'), new Set()).entries;
    const hot = new Set(e.result.hotspots.map((h) => h.node));
    const m = layoutMap(e.wf, hot);
    const at = (label: string) => m.nodes.find((n) => n.label === label)!;
    expect(at('Every 15 minutes').x).toBeLessThan(at('Pick 3 tickets').x);
    expect(at('Pick 3 tickets').x).toBeLessThan(at('Triage agent').x);
    expect(at('Triage agent').x).toBeLessThan(at('Parse result').x);
    expect(at('Tools ×6')).toBeTruthy();
    expect(m.nodes.find((n) => n.label === 'lookup_customer')).toBeUndefined();
    expect(at('OpenAI Chat Model (large)').y).toBeGreaterThan(at('Triage agent').y);
    expect(at('OpenAI Chat Model (large)').hot).toBe(true);
    expect(at('Triage agent').wide).toBe(true);
    // no two tiles overlap
    for (const a of m.nodes) for (const b of m.nodes) {
      if (a === b) continue;
      const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + 64 && b.y < a.y + 64;
      expect(overlap, `${a.label} / ${b.label}`).toBe(false);
    }
    for (const n of m.nodes) {
      expect(n.x + n.w).toBeLessThanOrEqual(m.width);
      expect(n.y + 64).toBeLessThanOrEqual(m.height);
    }
    expect(m.edges.some((x) => x.hot)).toBe(true);
  });
  test('cycles and disconnected nodes still get a place', () => {
    const wf = {
      nodes: [{ name: 'A', type: 'n8n-nodes-base.manualTrigger' }, { name: 'B', type: 'n8n-nodes-base.splitInBatches' }, { name: 'C', type: 'n8n-nodes-base.code' }, { name: 'Lonely', type: 'n8n-nodes-base.set' }],
      connections: { A: { main: [[{ node: 'B' }]] }, B: { main: [[{ node: 'C' }]] }, C: { main: [[{ node: 'B' }]] } },
    };
    const m = layoutMap(wf, new Set());
    expect(m.nodes).toHaveLength(4);
    expect(new Set(m.nodes.map((n) => `${n.x},${n.y}`)).size).toBe(4);
  });
});
