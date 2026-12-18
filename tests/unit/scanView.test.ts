import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { parseWorkflowFiles } from '../../src/lib/scanner/parse';
import { quote } from '../../src/lib/scanner/summary';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import {
  applyCollected, CALM_CHECK, guaranteeNote, checkLine, checkNotes, collect, countLine, errorCopy, fileLine, hotspotCards, hotspotLabel, iconFor, initialState, kindOf, layoutMap, nextState,
  nodeList, reportNote, rowViews, showsCustom, skippedLine, totalLabel, workflowsScanned,
} from '../../src/lib/scanView';
import { DEFAULT_SETTINGS, type PublicSettings } from '../../src/lib/settings';

const DS = DEFAULT_SETTINGS;
const custom = (over: (s: PublicSettings) => void): PublicSettings => {
  const s = structuredClone(DEFAULT_SETTINGS) as PublicSettings;
  over(s);
  return s;
};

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
  test('keepRaw: false leaves the raw export out (the /custom page never computes facts)', () => {
    expect(collect(parse('with-secrets.json'), new Set()).entries[0].raw).toBeDefined();
    const { entries } = collect(parse('with-secrets.json'), new Set(), [], { keepRaw: false });
    expect(entries).toHaveLength(1);
    expect('raw' in entries[0]).toBe(false);
  });
  test('keeps only sanitized workflows', () => {
    const { entries } = collect(parse('with-secrets.json'), new Set());
    expect(JSON.stringify(entries[0].wf)).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
  });
  describe('workflows with an n8n id', () => {
    const base = JSON.parse(readFileSync('tests/fixtures/gemini-classifier.json', 'utf8'));
    const edited = structuredClone(base);
    edited.nodes[0].parameters.rule.interval[0] = { field: 'minutes', minutesInterval: 1 };
    const file = (name: string, wf: unknown) => { const text = JSON.stringify(wf); return { name, text, bytes: text.length }; };
    test('the same file twice is one row', () => {
      const seen = new Set<string>();
      const a = collect(parse('gemini-classifier.json', 'gemini-classifier.json'), seen);
      expect(a.entries).toHaveLength(1);
      expect(a.files.map((f) => !!f.duplicate)).toEqual([false, true]);
      const b = collect(parse('gemini-classifier.json'), seen, a.entries);
      expect(b.entries).toHaveLength(0);
      expect(b.replaced).toEqual([]);
      expect(fileLine(b.files[0])).toBe('Already scanned.');
    });
    test('an edited re-export replaces the earlier row in place, with the new result', () => {
      const seen = new Set<string>();
      const first = collect(parse('demo-1-before.json', 'gemini-classifier.json'), seen);
      let rows = applyCollected([], first);
      expect(rows[1].result.hotspots.map((h) => h.rule)).toEqual(['large-model']);
      const second = collect(parseWorkflowFiles([file('gemini-classifier.json', edited)]), seen, rows);
      expect(second.entries).toEqual([]);
      expect(second.replaced.map((r) => r.index)).toEqual([1]);
      expect(second.files[0].duplicate).toBeUndefined();
      expect(fileLine(second.files[0])).toBe('2 cost hotspots · size S');
      rows = applyCollected(rows, second);
      expect(rows).toHaveLength(2);
      expect(rows[0].name).toBe('demo-1-before.json');
      expect(rows[1].result.hotspots.map((h) => h.rule).sort()).toEqual(['fast-schedule', 'large-model']);
      // the edited export is now the known one: dropping it again is a duplicate, the original replaces it back
      expect(collect(parseWorkflowFiles([file('gemini-classifier.json', edited)]), seen, rows).files[0].duplicate).toBe(true);
      const back = collect(parse('gemini-classifier.json'), seen, rows);
      expect(back.replaced.map((r) => r.index)).toEqual([1]);
      expect(back.replaced[0].entry.result.hotspots).toHaveLength(1);
    });
    test('both versions in one batch give one row with the later one', () => {
      const out = collect([...parse('gemini-classifier.json'), ...parseWorkflowFiles([file('edited.json', edited)])], new Set());
      expect(out.entries).toHaveLength(1);
      expect(out.entries[0].file).toBe('edited.json');
      expect(out.entries[0].result.hotspots).toHaveLength(2);
    });
    test('two different workflows without an id are never merged', () => {
      expect(collect(parse('demo-2-before.json', 'demo-2-after.json'), new Set()).entries).toHaveLength(2);
    });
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
    const q = quote(entries.map((e) => ({ name: e.name, result: e.result })), 'USD', DS.prices);
    const rows = rowViews(entries, q, 'USD', DS);
    expect(rows[0]).toMatchObject({ name: 'demo-1-before.json', nodes: '11 nodes', hotspots: '3 cost hotspots', size: 'M', price: '$690' });
    expect(rows[1]).toMatchObject({ hotspots: '1 cost hotspot', size: 'S', price: '$199' });
    expect(rows[2]).toMatchObject({ hotspots: 'No AI nodes', size: '—', price: '—', hot: false });
    expect(rows[3]).toMatchObject({ hotspots: 'No cost hotspots', size: 'S', price: '—', hot: false });
    expect(q.total).toBe(889);
    expect(rows.map((r) => r.guarantee)).toEqual(['90-day guarantee from $1,000/mo', '90-day guarantee from $300/mo', null, null]);
  });
  test('rows and totals in EUR and GBP', () => {
    const { entries } = collect(parse('demo-1-before.json', 'demo-3-before.json'), new Set());
    const at = (c: 'EUR' | 'GBP') => {
      const q = quote(entries.map((e) => ({ name: e.name, result: e.result })), c, DS.prices);
      return { prices: rowViews(entries, q, c, DS).map((r) => r.price), total: q.total };
    };
    expect(rowViews(entries, quote(entries.map((e) => ({ name: e.name, result: e.result })), 'EUR', DS.prices), 'EUR', DS).map((r) => r.guarantee)).toEqual(['90-day guarantee from €1,000/mo', '90-day guarantee from €300/mo']);
    expect(at('EUR')).toEqual({ prices: ['€639', '€179'], total: 818 });
    expect(at('GBP')).toEqual({ prices: ['£529', '£149'], total: 678 });
  });
  test('the guarantee note shows only for priced S and M rows', () => {
    const line = (size: 'S' | 'M' | 'L' | 'custom' | null, price: number | null) => ({ name: 'x', size, hotspots: price ? 1 : 0, price });
    const q = (...lines: ReturnType<typeof line>[]) => ({ lines, total: 0, custom: false });
    const cond = 'It applies when you spend $300+ a month on models for S, or $1,000+ for M (or the same in EUR or GBP).';
    expect(guaranteeNote(q(line('M', 690)), DS)).toBe(`The 90-day payback guarantee covers this fix. ${cond}`);
    expect(guaranteeNote(q(line('S', 199), line('M', 690)), DS)).toBe(`The 90-day payback guarantee covers these fixes. ${cond}`);
    expect(guaranteeNote(q(line('S', 199), line('L', 1690)), DS)).toBe(`The 90-day payback guarantee covers the S and M fixes. ${cond}`);
    expect(guaranteeNote(q(line('L', 1690)), DS)).toBeNull();
    expect(guaranteeNote(q(line('S', null)), DS)).toBeNull();
  });
  test('custom path when a workflow is custom size or more than 10 workflows', () => {
    expect(showsCustom({ lines: [], total: 0, custom: true }, DS)).toBe(true);
    const line = { name: 'x', size: 'S' as const, hotspots: 0, price: 199 };
    expect(showsCustom({ lines: Array(11).fill(line), total: 0, custom: false }, DS)).toBe(true);
    expect(showsCustom({ lines: Array(10).fill(line), total: 0, custom: false }, DS)).toBe(false);
    const unpriced = { ...line, hotspots: 0, price: null };
    expect(showsCustom({ lines: [...Array(10).fill(line), unpriced, unpriced], total: 0, custom: false }, DS)).toBe(false);
  });
  test('settings: the guarantee days and sizes in the note, the workflow count for the custom path, the size limits in collect', () => {
    const line = (size: 'S' | 'M' | 'L', price: number) => ({ name: 'x', size, hotspots: 1, price });
    const s = custom((x) => ((x.guarantee.days = 60), (x.guarantee.minSpend = { S: 300, M: null, L: 5000 }), (x.sizeLimits.workflows = 3)));
    expect(guaranteeNote({ lines: [line('S', 199), line('M', 690)], total: 0, custom: false }, s)).toBe(
      'The 60-day payback guarantee covers the S and L fixes. It applies when you spend $300+ a month on models for S, or $5,000+ for L (or the same in EUR or GBP).',
    );
    expect(showsCustom({ lines: Array(4).fill(line('S', 199)), total: 0, custom: false }, s)).toBe(true);
    expect(showsCustom({ lines: Array(3).fill(line('S', 199)), total: 0, custom: false }, s)).toBe(false);
    const big = custom((x) => (x.sizeLimits = { S: 3, M: 8, L: 20, workflows: 10 }));
    expect(collect(parse('demo-1-before.json'), new Set(), [], { limits: big.sizeLimits }).entries[0].result.size).toBe('S');
    expect(collect(parse('demo-1-before.json'), new Set(), [], { limits: DS.sizeLimits }).entries[0].result.size).toBe('M');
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
  test('notes the scan cannot decide on show as a "Check:" line on their node', () => {
    const [e] = collect(parse('calm-with-note.json'), new Set()).entries;
    expect(kindOf(e.result)).toBe('no-hotspots');
    const notes = checkNotes(e.result);
    expect(notes.map((n) => n.rule)).toEqual(['reprocess-check']);
    const item = nodeList(e).find((n) => n.name === notes[0].node)!;
    expect(item.checks).toEqual([checkLine(notes[0])]);
    expect(item.checks![0]).toBe(`${notes[0].found}. ${notes[0].fix}`);
    expect(item.hot).toBe(false);
    expect(nodeList(e).filter((n) => n.checks)).toHaveLength(1);
    expect(CALM_CHECK).toBe('The scan can’t see inside one step, so check the note below.');
  });
  test('sub-workflow notes are not "Check:" lines', () => {
    const [e] = collect(parse('sub-workflow.json'), new Set()).entries;
    expect(checkNotes(e.result)).toEqual([]);
    expect(nodeList(e).some((n) => n.checks)).toBe(false);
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
  test('long sibling sub-node labels get slots that do not overlap', async () => {
    const { mapMarkup } = await import('../../src/lib/reportHtml');
    const L = '@n8n/n8n-nodes-langchain.';
    const wf = {
      nodes: [
        { name: 'When chat message received', type: `${L}chatTrigger` },
        { name: 'Support agent', type: `${L}agent` },
        { name: 'OpenAI Chat Model', type: `${L}lmChatOpenAi` },
        { name: 'Window Buffer Memory', type: `${L}memoryBufferWindow` },
        { name: 'lookup_customer', type: `${L}toolCode` },
        { name: 'get_order_status', type: `${L}toolCode` },
      ],
      connections: {
        'When chat message received': { main: [[{ node: 'Support agent' }]] },
        'OpenAI Chat Model': { ai_languageModel: [[{ node: 'Support agent' }]] },
        'Window Buffer Memory': { ai_memory: [[{ node: 'Support agent' }]] },
        lookup_customer: { ai_tool: [[{ node: 'Support agent' }]] },
        get_order_status: { ai_tool: [[{ node: 'Support agent' }]] },
      },
    };
    const m = layoutMap(wf, new Set());
    const subs = m.nodes.filter((n) => n.y > m.nodes.find((x) => x.label === 'Support agent')!.y);
    expect(subs.map((n) => n.label)).toEqual(['OpenAI Chat Model', 'Window Buffer Memory', 'lookup_customer', 'get_order_status']);
    // label boxes (centred under the tile, labelW wide) on one row never overlap, and never pass the map's edges
    const box = (n: (typeof m.nodes)[number]) => [n.x + n.w / 2 - n.labelW / 2, n.x + n.w / 2 + n.labelW / 2] as const;
    for (const a of m.nodes) for (const b of m.nodes) {
      if (a === b || a.wide || b.wide || a.y !== b.y) continue;
      const [a0, a1] = box(a), [b0, b1] = box(b);
      expect(a0 < b1 && b0 < a1, `${a.label} / ${b.label}`).toBe(false);
    }
    for (const n of m.nodes) {
      expect(box(n)[0]).toBeGreaterThanOrEqual(0);
      expect(box(n)[1]).toBeLessThanOrEqual(m.width);
    }
    // the markup holds each label to its slot (CSS ellipsis) and keeps the full name in the text and the title
    const html = mapMarkup(m, 1);
    const lookup = subs.find((n) => n.label === 'lookup_customer')!;
    expect(lookup.labelW).toBeLessThan(124);
    expect(html).toContain(`<span class="m-label" title="lookup_customer" style="max-width:${lookup.labelW}px">lookup_customer</span>`);
    expect(html).toContain(`<span class="m-label" title="get_order_status" style="max-width:${lookup.labelW}px">get_order_status</span>`);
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

test('demo-3-after keeps a seen-list, so it has no note', () => {
  const [e] = collect(parse('demo-3-after.json'), new Set()).entries;
  expect(e.result.notes).toEqual([]);
});

describe('code step resend (same line and rules as the sign-in page)', () => {
  test('a sent code waits resendAfter, then offers the action', async () => {
    const v = await import('../../src/lib/scanView');
    const { resendLine } = await import('../../src/lib/authView');
    let r = v.resendSent(2);
    let view = v.resendView(r, false);
    expect(view).toMatchObject({ showLine: true, sendNew: false, canSend: false, notice: { alert: '', wait: '' } });
    expect(view.line).toEqual(resendLine(2));
    expect(view.line.wait).toBe('resend in 0:02');
    r = v.resendTick(r);
    expect(v.resendView(r, false).line.wait).toBe('resend in 0:01');
    r = v.resendTick(r);
    view = v.resendView(r, false);
    expect(view.canSend).toBe(true);
    expect(view.line).toEqual({ before: 'No email? Check spam, or ', action: 'send a new code', wait: null, after: '.' });
    expect(v.resendTick(r)).toBe(r);
  });
  test('fractions round up and nothing goes below zero', async () => {
    const v = await import('../../src/lib/scanView');
    expect(v.resendSent(29.2).resendIn).toBe(30);
    expect(v.resendSent(-5).resendIn).toBe(0);
    expect(v.RESEND_IDLE).toEqual({ resendIn: 0, tooMany: false });
  });
  test('a refused resend (429) shows its wait in the error line until it is over', async () => {
    const v = await import('../../src/lib/scanView');
    let r = v.resendRefused(61);
    expect(v.resendView(r, false)).toMatchObject({ canSend: false, notice: { alert: 'Too many codes requested.', wait: 'Try again in 1:01.' } });
    expect(v.resendRefused().resendIn).toBe(30);
    expect(v.resendRefused(0).resendIn).toBe(1);
    r = v.resendRefused(1);
    r = v.resendTick(r);
    expect(r).toEqual({ resendIn: 0, tooMany: false });
    expect(v.resendView(r, false)).toMatchObject({ canSend: true, notice: { alert: '', wait: '' } });
  });
  test('after a wrong or expired code "Send a new code" replaces the line and works at once', async () => {
    const v = await import('../../src/lib/scanView');
    expect(v.resendView(v.resendSent(30), true)).toMatchObject({ showLine: false, sendNew: true, canSend: true });
  });
});

describe('code step and saving (Auth board state 4)', () => {
  const rows = () => collect(parse('demo-1-before.json', 'demo-3-before.json'), new Set()).entries;

  test('copy is the board text', async () => {
    const v = await import('../../src/lib/scanView');
    expect(v.codeStepLine('ros@acme.io')).toBe('Enter the code we sent to ros@acme.io to open the full report.');
    expect(v.OPEN_REPORT).toBe('Open the report');
    expect(reportNote(1)).toContain('comes to your email');
  });

  test('saveItems carries the file name and the sanitized workflow', async () => {
    const v = await import('../../src/lib/scanView');
    const items = v.saveItems(rows());
    expect(items.map((i) => i.fileName)).toEqual(['demo-1-before.json', 'demo-3-before.json']);
    expect(Array.isArray(items[0].workflow.nodes)).toBe(true);
  });

  test('a pending scan survives a round trip with the same keys, names and results', async () => {
    const v = await import('../../src/lib/scanView');
    const before = rows();
    const back = v.unpackPending(v.packPending(before), DS.sizeLimits)!;
    expect(back.map((e) => [e.file, e.name, e.key])).toEqual(before.map((e) => [e.file, e.name, e.key]));
    expect(back[0].result.hotspots.length).toBe(before[0].result.hotspots.length);
  });

  test('unpackPending refuses anything that is not a pending scan', async () => {
    const v = await import('../../src/lib/scanView');
    for (const bad of [null, '', 'x', '{}', '{"v":2,"items":[]}', '{"v":1,"items":[]}', '{"v":1,"items":[{"file":1}]}']) expect(v.unpackPending(bad, DS.sizeLimits)).toBeNull();
  });
});
