import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { scanWorkflow } from '../../src/lib/scanner/scan';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { load } from './helpers';

const rules = (f: string) => scanWorkflow(load(f)).hotspots.map(h => h.rule).sort();
test('demo 1 before', () => expect(rules('demo-1-before')).toEqual(['large-model', 'many-tools', 'tool-push']));
test('demo 2 before', () => expect(rules('demo-2-before')).toEqual(['large-model', 'long-memory']));
test('demo 3 before', () => expect(rules('demo-3-before')).toEqual(['fast-schedule']));
test.each(['demo-1-after', 'demo-2-after', 'demo-3-after'])('%s is clean', f => expect(rules(f)).toEqual([]));
test('sizes', () => {
  expect(scanWorkflow(load('demo-1-before')).size).toBe('M');
  expect(scanWorkflow(load('demo-3-before')).size).toBe('S');
});
test('sizes follow the size limits passed in (plan 4, Task 2)', () => {
  // demo-1-before has 3 AI nodes (sizePoints): M under the defaults (S ≤ 2), S under S ≤ 3.
  expect(scanWorkflow(load('demo-1-before')).sizePoints).toBe(3);
  expect(scanWorkflow(load('demo-1-before'), { S: 3, M: 8, L: 20, workflows: 10 }).size).toBe('S');
  expect(scanWorkflow(load('demo-1-before'), DEFAULT_SETTINGS.sizeLimits).size).toBe('M');
  expect(scanWorkflow(load('three-agents-l'), { S: 1, M: 2, L: 8, workflows: 10 }).size).toBe('custom');
});
test('sub-workflow note', () => expect(scanWorkflow(load('sub-workflow')).notes.map(n => n.rule)).toContain('sub-workflow'));
test('no sub-workflow note when an AI root exists', () =>
  expect(scanWorkflow(load('demo-1-before')).notes.map(n => n.rule)).not.toContain('sub-workflow'));
test.each(['demo-1-before', 'demo-2-before', 'demo-3-before', 'demo-1-after', 'demo-2-after', 'demo-3-after'])(
  'sanitizing keeps the hotspots of %s', f => {
    const wf = load(f);
    expect(scanWorkflow(sanitizeWorkflow(wf)).hotspots.map(h => h.rule).sort()).toEqual(scanWorkflow(wf).hotspots.map(h => h.rule).sort());
  });

// Google Gemini and Vertex chat model nodes keep the model in `modelName`, not `model`.
describe('Gemini / Vertex modelName', () => {
  const classifier = (model: Record<string, unknown>, type = '@n8n/n8n-nodes-langchain.lmChatGoogleGemini') => ({
    nodes: [
      { name: 'Classify', type: '@n8n/n8n-nodes-langchain.textClassifier', parameters: { inputText: '={{ $json.body }}' } },
      { name: 'Model', type, parameters: model },
    ],
    connections: { Model: { ai_languageModel: [[{ node: 'Classify', type: 'ai_languageModel', index: 0 }]] } },
  });
  test.each([
    ['string', classifier({ modelName: 'models/gemini-2.5-pro' })],
    ['resource locator', classifier({ modelName: { __rl: true, mode: 'list', value: 'models/gemini-2.5-pro', cachedResultName: 'Gemini 2.5 Pro' } })],
    ['Vertex', classifier({ modelName: 'gemini-2.5-pro' }, '@n8n/n8n-nodes-langchain.lmChatGoogleVertex')],
  ])('a Text Classifier on gemini-2.5-pro (%s) gets the large-model hotspot, raw and sanitized', (_, wf) => {
    for (const w of [wf, sanitizeWorkflow(wf as any)]) {
      const r = scanWorkflow(w as any);
      expect(r.hotspots.map((h) => h.rule)).toEqual(['large-model']);
      expect(r.hotspots[0].node).toBe('Model');
      expect(r.hotspots[0].fix).toContain('gemini-2.5-flash-lite');
      expect(r.roots[0].model).toContain('gemini-2.5-pro');
    }
  });
  test('a small Gemini model is not flagged', () => {
    expect(scanWorkflow(classifier({ modelName: 'models/gemini-2.5-flash-lite' }) as any).hotspots).toEqual([]);
  });
  test('the fixture with an id is flagged too', () => {
    expect(rules('gemini-classifier')).toEqual(['large-model']);
    expect(scanWorkflow(sanitizeWorkflow(load('gemini-classifier'))).hotspots.map((h) => h.rule)).toEqual(['large-model']);
  });
});
