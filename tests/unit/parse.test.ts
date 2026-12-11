import { parseWorkflowFiles, sanitizeWorkflow, workflowKey, keyId, MAX_FILE_BYTES } from '../../src/lib/scanner/parse';
import { file, load, parse } from './helpers';
import { scanWorkflow } from '../../src/lib/scanner/scan';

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
test('demo-2 before and after have the same node set but different keys', () => {
  const [a, b] = parseWorkflowFiles([file('demo-2-before'), file('demo-2-after')]) as any[];
  expect(a.key).not.toBe(b.key);
});
test('a re-export that differs only in a secret or the webhook path has the same key', () => {
  const wf = JSON.parse(file('with-secrets').text);
  wf.nodes[0].parameters.path = 'another-hook-path';
  wf.nodes[1].parameters.apiKey = 'sk-test-999999';
  wf.nodes[1].parameters.headerParameters.parameters[0].value = 'Bearer zzz';
  wf.pinData = {};
  const t = JSON.stringify(wf);
  const [a, b] = parseWorkflowFiles([file('with-secrets'), { name: 'again.json', text: t, bytes: t.length }]) as any[];
  expect(a.key).toBe(b.key);
});
test('a change the scanner reads changes the key', () => {
  const wf = JSON.parse(file('demo-1-before').text);
  wf.nodes.find((n: any) => n.type.endsWith('lmChatOpenAi')).parameters.model = 'gpt-5-mini';
  const t = JSON.stringify(wf);
  const [a, b] = parseWorkflowFiles([file('demo-1-before'), { name: 'b.json', text: t, bytes: t.length }]) as any[];
  expect(a.key).not.toBe(b.key);
});
test('each workflow of a multi-workflow file has its own key', () => {
  const p = parse('cli-export-array');
  expect(p.keys).toHaveLength(3);
  expect(new Set(p.keys).size).toBe(3);
});
test('sanitize copies connections with only node, type and index', () => {
  const raw = { nodes: [{ name: 'A', type: 'x' }, { name: 'B', type: 'y' }], connections: { A: { main: [[{ node: 'B', type: 'main', index: 0, secret: 'sk-live-1234567890' }]], bad: 'x' }, C: null } } as any;
  const s = sanitizeWorkflow(raw);
  expect(s.connections).toEqual({ A: { main: [[{ node: 'B', type: 'main', index: 0 }]] } });
  expect(s.connections).not.toBe(raw.connections);
  expect(s.connections!.A).not.toBe(raw.connections.A);
});
test('the key is the workflow id plus a content hash when an id is present', () => {
  const t = JSON.stringify({ id: 'wf-42', nodes: [], connections: {} });
  const key = (parseWorkflowFiles([{ name: 'a.json', text: t, bytes: t.length }])[0] as any).key;
  expect(key).toMatch(/^wf-42:[0-9a-f]{8}$/);
  expect(keyId(key)).toBe('wf-42');
  const noId = JSON.stringify({ nodes: [], connections: {} });
  expect(keyId((parseWorkflowFiles([{ name: 'b.json', text: noId, bytes: noId.length }])[0] as any).key)).toBeNull();
});
test('an edited re-export keeps its id but gets a new key; a secret-only change does not', () => {
  const wf = load('gemini-classifier');
  const edited = structuredClone(wf);
  edited.nodes[2].parameters!.modelName = 'models/gemini-2.5-flash-lite';
  const secret = structuredClone(wf);
  (secret.nodes[1].parameters as any).apiKey = 'sk-live-aaaaaaaaaaaaaaaa';
  const [a, b, c] = [wf, edited, secret].map(workflowKey);
  expect(a).toMatch(/^Xk3dLq9PzR2mT8vA:/);
  expect(keyId(b)).toBe(keyId(a));
  expect(b).not.toBe(a);
  expect(c).toBe(a);
});
test('sanitize keeps a Gemini modelName whole (string and resource locator)', () => {
  const rl = { __rl: true, mode: 'list', value: 'models/gemini-2.5-pro-preview-06-05', cachedResultName: 'models/gemini-2.5-pro-preview-06-05' };
  const wf = { nodes: [{ name: 'G', type: '@n8n/n8n-nodes-langchain.lmChatGoogleGemini', parameters: { modelName: rl } },
    { name: 'V', type: '@n8n/n8n-nodes-langchain.lmChatGoogleVertex', parameters: { modelName: 'gemini-2.5-pro' } }] } as any;
  const s = sanitizeWorkflow(wf);
  expect(s.nodes[0].parameters!.modelName).toEqual(rl);
  expect(s.nodes[1].parameters!.modelName).toBe('gemini-2.5-pro');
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
test('sanitize keeps header names but drops their values', () => {
  const s = JSON.stringify(sanitizeWorkflow(parse('with-secrets').workflows[0]));
  expect(s).toContain('Accept');
  expect(s).not.toContain('application/json');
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

const one = (node: any, extra: any = {}) => sanitizeWorkflow({ nodes: [{ name: 'N', ...node }], connections: {}, ...extra });
const dump = (v: unknown) => JSON.stringify(v);
const http = (parameters: any) => ({ type: 'n8n-nodes-base.httpRequest', parameters });

describe('sanitize leak forms', () => {
  test('jsonHeaders and jsonQuery are dropped', () => {
    const s = dump(one(http({ specifyHeaders: 'json', jsonHeaders: '{"Authorization":"Bearer sk-live-aaaaaaaaaa"}', jsonQuery: '{"api_key":"zzz999"}' })));
    expect(s).not.toMatch(/Authorization|sk-live|zzz999/);
  });
  test('jsonBody keeps only the model pair', () => {
    const w = one(http({ url: 'https://api.openai.com/v1/chat', jsonBody: '{"model":"gpt-4.1","api_key":"qqq-secret-111","messages":[]}' }));
    expect(w.nodes[0].parameters!.jsonBody).toBe('{"model":"gpt-4.1"}');
    expect(dump(w)).not.toContain('qqq-secret');
  });
  test('expression URL with ?key= under another name', () => {
    expect(dump(one(http({ endpoint: '={{ $env.BASE }}/v1?key=abc123', note: 'see https://x.io/p?token=tok999 now' })))).not.toMatch(/abc123|tok999|x\.io\/p/);
  });
  test('URL userinfo is removed, also on a kept model-API origin', () => {
    const w = one(http({ url: 'https://user:pass@api.openai.com/v1?key=k1k1k1', other: 'ftp-like https://bob:hunter2@host.example/a' }));
    expect(w.nodes[0].parameters!.url).toBe('https://api.openai.com');
    expect(dump(w)).not.toMatch(/user:pass|hunter2|k1k1k1/);
  });
  test('hardcoded tokens in Code and prompt text', () => {
    const w = one({ type: 'n8n-nodes-base.code', parameters: { jsCode: "const k='sk-abcdefghijkl123456'; headers.Authorization = 'Bearer eyJhbGciOiJIUzI1NiJ9abc'; const lastRun = 1; const t = 'ghp_abcdefgh12345678'; // 0123456789abcdef0123456789abcdef01" } });
    const s = dump(w);
    expect(s).not.toMatch(/sk-abcdef|eyJhbGci|ghp_abcdefgh|0123456789abcdef0123/);
    expect(w.nodes[0].parameters!.jsCode).toContain('lastRun');
  });
  test('workflow and node extras are absent', () => {
    const w = one({ type: 'n8n-nodes-base.webhook', webhookId: 'wh-prod-777', notes: 'my note', credentials: { a: 1 }, parameters: { path: 'p' } },
      { meta: { instanceId: 'inst-123' }, staticData: { x: 1 }, settings: { a: 1 }, tags: [{ name: 't' }], shared: [{ id: 's' }], pinData: { N: [] } });
    expect(dump(w)).not.toMatch(/wh-prod-777|my note|inst-123|staticData|settings|tags|shared|pinData|credentials/);
  });
});
test('nodes that are not objects with string name and type are not a workflow', () => {
  const t = JSON.stringify({ nodes: [{ name: 'A', type: 'x' }, 'oops'], connections: {} });
  expect((parseWorkflowFiles([{ name: 'a.json', text: t, bytes: t.length }])[0] as any).error).toBe('not-workflow');
  const t2 = JSON.stringify({ nodes: [{ name: 'A' }] });
  expect((parseWorkflowFiles([{ name: 'a.json', text: t2, bytes: t2.length }])[0] as any).error).toBe('not-workflow');
});

test('long model ids survive and keep the large-model hotspot', () => {
  const model = 'anthropic/claude-3-5-sonnet-20241022';
  const wf: any = {
    nodes: [
      { name: 'Classify', type: '@n8n/n8n-nodes-langchain.textClassifier', parameters: { text: 'Return only the category.' } },
      { name: 'LM', type: '@n8n/n8n-nodes-langchain.lmChatOpenRouter', parameters: { model: { __rl: true, value: model, mode: 'list', cachedResultName: model } } },
      { name: 'LM2', type: '@n8n/n8n-nodes-langchain.lmChatOpenRouter', parameters: { model } },
    ],
    connections: { LM: { ai_languageModel: [[{ node: 'Classify', type: 'ai_languageModel', index: 0 }]] } },
  };
  const s = sanitizeWorkflow(wf);
  expect(s.nodes[1].parameters!.model.value).toBe(model);
  expect(s.nodes[2].parameters!.model).toBe(model);
  expect(scanWorkflow(s).hotspots.map(h => h.rule)).toEqual(['large-model']);
  expect(scanWorkflow(s).hotspots.map(h => h.rule)).toEqual(scanWorkflow(wf).hotspots.map(h => h.rule));
});
test('userinfo containing a slash is fully removed', () => {
  const w = sanitizeWorkflow({ nodes: [{ name: 'N', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://user:pa/ss@api.openai.com/v1', other: 'see https://user:pa/ss@host.example/x' } }], connections: {} });
  expect(w.nodes[0].parameters!.url).toBe('https://api.openai.com');
  expect(JSON.stringify(w)).not.toMatch(/user:pa|ss@/);
});

describe('URLs are reduced with the URL parser', () => {
  const llm = 'https://api.openai.com/v1/chat?user=a@b.co';
  test('@ in the query keeps the host (url key and free text)', () => {
    const w: any = { nodes: [{ name: 'Call', type: 'n8n-nodes-base.httpRequest', parameters: { url: llm, note: `call ${llm} now` } }], connections: {} };
    const s = sanitizeWorkflow(w);
    expect(s.nodes[0].parameters!.url).toBe('https://api.openai.com');
    expect(s.nodes[0].parameters!.note).toBe('call https://api.openai.com now');
    expect(scanWorkflow(s).aiRootNodes).toBe(1);
    expect(JSON.stringify(s)).not.toMatch(/b\.co/);
  });
  test('userinfo with a slash is still removed in free text and url', () => {
    const w: any = { nodes: [{ name: 'N', type: 'n8n-nodes-base.httpRequest', parameters: { url: '={{ 1 }}https://u:p/q@api.openai.com/v1', note: 'x https://u:p/q@host.example/y' } }], connections: {} };
    expect(JSON.stringify(sanitizeWorkflow(w))).not.toMatch(/u:p|q@/);
  });
  test('empty model value stays empty', () => {
    const w: any = { nodes: [{ name: 'N', type: 'x', parameters: { model: '' } }], connections: {} };
    expect(sanitizeWorkflow(w).nodes[0].parameters!.model).toBe('');
  });
});

test('sanitizeWorkflow keeps id and name only when they are strings', () => {
  const wf: any = { id: { a: 1 }, name: 42, nodes: [], connections: {} };
  const out = sanitizeWorkflow(wf);
  expect('id' in out).toBe(false);
  expect('name' in out).toBe(false);
  const ok = sanitizeWorkflow({ id: 'wf-1', name: 'Triage', nodes: [], connections: {} } as any);
  expect(ok.id).toBe('wf-1');
  expect(ok.name).toBe('Triage');
});

describe('sanitize keeps numeric token limits and retry settings', () => {
  test('maxTokens and maxTokensToSample survive as numbers; a string or a secret-like key does not', () => {
    const s = one({ type: 'n8n-nodes-base.x', parameters: { options: { maxTokens: 512, maxTokensToSample: 1024, max_tokens: 7, accessToken: 'abc', maxTokensNote: 'x' } } });
    expect(s.nodes[0].parameters).toEqual({ options: { maxTokens: 512, maxTokensToSample: 1024, max_tokens: 7 } });
    expect(dump(one({ type: 'n8n-nodes-base.x', parameters: { options: { maxTokens: 'sk-live-secret-value-12345' } } }))).not.toContain('sk-live');
  });
  test('retryOnFail, maxTries and waitBetweenTries are kept only as a boolean and numbers', () => {
    const s = one({ type: 'n8n-nodes-base.x', retryOnFail: true, maxTries: 3, waitBetweenTries: 2000, notes: 'private', parameters: {} });
    expect(s.nodes[0]).toMatchObject({ retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
    expect(dump(s)).not.toContain('private');
    const odd = one({ type: 'n8n-nodes-base.x', retryOnFail: 'yes', maxTries: 'many', parameters: {} });
    expect(odd.nodes[0]).not.toHaveProperty('retryOnFail');
    expect(odd.nodes[0]).not.toHaveProperty('maxTries');
  });
});
