import { parseWorkflowFiles, sanitizeWorkflow, MAX_FILE_BYTES } from '../../src/lib/scanner/parse';
import { file, parse } from './helpers';

test('CLI array export gives several workflows', () => expect(parse('cli-export-array').workflows.length).toBe(3));
test('single workflow object is accepted', () => expect(parse('demo-1-before').workflows.length).toBe(1));
test('credentials export is rejected', () => expect(parse('credentials').error).toBe('not-workflow'));
test('broken JSON', () => expect(parse('broken').error).toBe('not-json'));
test('too large', () => expect((parseWorkflowFiles([{ name: 'x.json', text: '{}', bytes: MAX_FILE_BYTES + 1 }])[0] as any).error).toBe('too-large'));
test('same workflow twice has the same key', () => {
  const [a, b] = parseWorkflowFiles([file('demo-1-before'), file('demo-1-before')]) as any[];
  expect(a.key).toBe(b.key);
});
test('different workflows have different keys', () => {
  const [a, b] = parseWorkflowFiles([file('demo-1-before'), file('demo-2-before')]) as any[];
  expect(a.key).not.toBe(b.key);
});
test('workflow id is the key when present', () => {
  const t = JSON.stringify({ id: 'wf-42', nodes: [], connections: {} });
  expect((parseWorkflowFiles([{ name: 'a.json', text: t, bytes: t.length }])[0] as any).key).toBe('wf-42');
});
test('sanitize strips secrets', () => {
  const s = JSON.stringify(sanitizeWorkflow(parse('with-secrets').workflows[0]));
  expect(s).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz|api\.example\.com/);
});
test('sanitize does not mutate its input', () => {
  const wf = parse('with-secrets').workflows[0];
  const before = JSON.stringify(wf);
  sanitizeWorkflow(wf);
  expect(JSON.stringify(wf)).toBe(before);
});
test('sanitize keeps non-secret header entries', () => {
  const s = JSON.stringify(sanitizeWorkflow(parse('with-secrets').workflows[0]));
  expect(s).toContain('application/json');
});
test('sanitize keeps what the scanner needs: model-API host and fixed-vs-expression session key', () => {
  const wf: any = {
    nodes: [
      { name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://api.openai.com/v1/chat/completions?x=1' } },
      { name: 'Mem', type: '@n8n/n8n-nodes-langchain.memoryBufferWindow', parameters: { sessionKey: 'support-secret', contextWindowLength: 20 } },
    ],
    connections: {},
  };
  const s = sanitizeWorkflow(wf);
  expect(s.nodes[0].parameters!.url).toBe('https://api.openai.com');
  expect(s.nodes[1].parameters).toEqual({ sessionKey: 'fixed', contextWindowLength: 20 });
});
