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
test('sub-workflow note', () => expect(scanWorkflow(load('sub-workflow')).notes.map(n => n.rule)).toContain('sub-workflow'));
test('no sub-workflow note when an AI root exists', () =>
  expect(scanWorkflow(load('demo-1-before')).notes.map(n => n.rule)).not.toContain('sub-workflow'));
test.each(['demo-1-before', 'demo-2-before', 'demo-3-before', 'demo-1-after', 'demo-2-after', 'demo-3-after'])(
  'sanitizing keeps the hotspots of %s', f => {
    const wf = load(f);
    expect(scanWorkflow(sanitizeWorkflow(wf)).hotspots.map(h => h.rule).sort()).toEqual(scanWorkflow(wf).hotspots.map(h => h.rule).sort());
  });
