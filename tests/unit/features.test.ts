import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { createHmac, createHash } from 'node:crypto';
import { scanWorkflow, SCANNER_V, SCANNER_VERSIONS, FILTERS } from '../../src/lib/scanner/scan';
import { sanitizeWorkflow } from '../../src/lib/scanner/parse';
import { PRICES_V, PRICES_VERSIONS } from '../../src/lib/scanner/prices';
import { N8N_NODE_TYPES } from '../../src/lib/scanner/n8n-node-types';
import { sha256Hex, hmacSha256Hex } from '../../src/lib/scanner/sha256';
import { pepperHash } from '../../worker/lib/pepper';
import {
  CAPS, FEATURES_V, LIMITS, NODE_TYPE_SET, classAFactsSchema, intOrNull, extractFeatures, guessLanguage, promptFeatures, type ClassAFacts, type FeatureContext,
} from '../../src/lib/scanner/features';
import { load } from './helpers';

const CTX: FeatureContext = { pricesV: PRICES_V, scannerV: SCANNER_V, sitePrices: DEFAULT_SETTINGS.prices };
const facts = (name: string, ctx: Partial<FeatureContext> = {}): ClassAFacts => {
  const wf = load(name);
  return extractFeatures(wf, scanWorkflow(wf), { ...CTX, ...ctx });
};
const FIXTURES = ['demo-1-before', 'demo-1-after', 'demo-2-before', 'demo-2-after', 'demo-3-before', 'demo-3-after', 'ai-with-secrets',
  'with-secrets', 'gemini-classifier', 'three-agents-l', 'sub-workflow', 'calm-with-note', 'rag-docs-agent', 'community-node'];

describe('promptFeatures clamps (BA2)', () => {
  test('a prompt longer than the cap that is all expression gives staticShare 0, not a negative', () => {
    const text = `={{ ${'x'.repeat(CAPS.promptChars * 2)} }}`;
    const p = promptFeatures(text);
    expect(p.chars).toBe(CAPS.promptChars);
    expect(p.staticShare).toBeGreaterThanOrEqual(0);
    expect(p.staticShare).toBeLessThanOrEqual(1);
  });
});

describe('hashing helpers', () => {
  test('known SHA-256 vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });
  test('matches node:crypto around the block boundaries, with unicode', () => {
    for (const n of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 1000]) {
      const s = 'é'.repeat(Math.floor(n / 2)) + 'a'.repeat(n % 2) + (n % 3 ? 'ü€' : '');
      expect(sha256Hex(s)).toBe(createHash('sha256').update(s, 'utf8').digest('hex'));
    }
  });
  test('HMAC matches node:crypto, also for a key longer than a block', () => {
    for (const key of ['k', 'a-long-pepper-string', 'x'.repeat(64), 'y'.repeat(200)])
      expect(hmacSha256Hex(key, 'message ü')).toBe(createHmac('sha256', key).update('message ü', 'utf8').digest('hex'));
  });
  test('pepperHash is the HMAC of the browser hash; bad input gives null; no pepper throws', () => {
    const h = sha256Hex('x');
    expect(pepperHash('pep', h)).toBe(createHmac('sha256', 'pep').update(h).digest('hex'));
    expect(pepperHash('pep', h)).not.toBe(h);
    expect(pepperHash('pep', 'Acme')).toBeNull();
    expect(pepperHash('pep', null)).toBeNull();
    expect(() => pepperHash('', h)).toThrow();
  });
});

describe('workflow structure (section A)', () => {
  test('demo 1 before: schedule every 15 minutes, six code tools, no memory', () => {
    const f = facts('demo-1-before');
    const wf = load('demo-1-before');
    expect(f.featuresV).toBe(FEATURES_V);
    expect(f.scannerV).toBe(SCANNER_V);
    expect(f.pricesV).toBe(PRICES_V);
    expect(f.workflow).toMatchObject({ nodeCount: 11, aiNodeCount: 3, aiRootCount: 1, size: 'M', loopCount: 0, errorWorkflowSet: false, disabledCount: 0 });
    expect(f.workflow.trigger).toEqual({ kind: 'schedule', count: 1, intervalMinutes: 15, pollMinutes: null });
    expect(f.workflow.nodeTypes).toEqual({
      '@n8n/n8n-nodes-langchain.agent': 1, '@n8n/n8n-nodes-langchain.lmChatOpenAi': 1, '@n8n/n8n-nodes-langchain.toolCode': 6,
      'n8n-nodes-base.code': 2, 'n8n-nodes-base.scheduleTrigger': 1,
    });
    expect(f.workflow.typeVersions).toEqual({ min: 1.1, max: 2.2, distinct: 4 });
    expect(f.workflow.levers).toMatchObject({ codeNodes: 2, routing: false, filterBeforeAi: false });
    const toolChars = wf.nodes.filter((n) => n.type.endsWith('toolCode')).map((n) => String(n.parameters!.description).length);
    expect(f.agents).toEqual([{
      toolCount: 6, toolKinds: { code: 6 }, toolDescriptionChars: toolChars.reduce((a, b) => a + b, 0),
      toolDescriptionMax: Math.max(...toolChars), memoryKind: 'none', memoryWindow: null, maxIterations: null,
    }]);
    expect(f.aiNodes.map((a) => [a.kind, a.provider, a.model])).toEqual([['agent', 'openai', 'gpt-4.1'], ['llm', 'openai', 'gpt-4.1']]);
    expect(f.outcome.hotspots.map((h) => [h.rule, h.value, h.model])).toEqual([['large-model', null, 'gpt-4.1'], ['tool-push', null, 'none'], ['many-tools', 6, 'none']]);
    expect(f.outcome.notes).toEqual({ 'reprocess-check': 1 });
    expect(f.outcome.runsSource).toBe('schedule');
    expect(f.outcome.runsPerMonth).toBe(2880);
    expect(f.outcome.nowPerMonth).toBeGreaterThan(f.outcome.afterPerMonth!);
  });

  test('demo 1 prompt: static share, variables, a numbered list, role, constraints, reasoning', () => {
    const [p] = facts('demo-1-before').prompts;
    expect(p.nodeKind).toBe('agent');
    expect(p.variables).toBe(2);
    expect(p.staticShare).toBeCloseTo(1 - 40 / p.chars, 2); // two expressions of 21 and 19 characters
    expect(p.estTokens).toBe(Math.round(p.chars / 4));
    expect(p).toMatchObject({ bullets: 10, hasRole: true, hasTask: true, hasOutputFormat: true, hasJsonSchema: false, hasReasoning: true, language: 'en', examples: 0, duplicates: 0 });
    expect(p.systemShare).toBeGreaterThan(0.9);
    expect(p.constraints).toBeGreaterThanOrEqual(2);
  });

  test('demo 1 after: a chain with a JSON reply shape and one small model', () => {
    const f = facts('demo-1-after');
    expect(f.workflow).toMatchObject({ aiNodeCount: 2, size: 'S' });
    expect(f.aiNodes.map((a) => [a.kind, a.model])).toEqual([['chain', 'gpt-4.1-mini'], ['llm', 'gpt-4.1-mini']]);
    expect(f.prompts[0]).toMatchObject({ nodeKind: 'chain', hasJsonSchema: true, hasOutputFormat: true });
    expect(f.outcome.hotspots).toEqual([]);
    expect(f.agents).toEqual([]);
  });

  test('demo 2 before: buffer memory of 50 exchanges, every 30 minutes', () => {
    const f = facts('demo-2-before');
    expect(f.workflow.trigger.intervalMinutes).toBe(30);
    expect(f.agents[0]).toMatchObject({ toolCount: 0, toolKinds: {}, memoryKind: 'buffer_window', memoryWindow: 50 });
    expect(f.outcome.hotspots.find((h) => h.rule === 'long-memory')).toMatchObject({ value: 50, effect: 'high' });
    expect(facts('demo-2-after').agents[0].memoryWindow).toBe(6);
    expect(facts('demo-2-after').aiNodes[1].model).toBe('gpt-4.1-mini');
  });

  test('demo 3: the schedule interval drops from every minute to every 15 minutes', () => {
    const b = facts('demo-3-before'), a = facts('demo-3-after');
    expect(b.workflow.trigger.intervalMinutes).toBe(1);
    expect(a.workflow.trigger.intervalMinutes).toBe(15);
    expect(b.outcome.hotspots).toEqual([{ rule: 'fast-schedule', effect: 'high', value: 43200, model: 'none' }]);
    expect(a.outcome.hotspots).toEqual([]);
  });

  test('ai-with-secrets: a webhook plus a schedule, one direct OpenAI call, no prompt text', () => {
    const f = facts('ai-with-secrets');
    expect(f.workflow.trigger).toMatchObject({ kind: 'webhook', count: 2 });
    expect(f.directLlm).toEqual({ openai: 1 });
    expect(f.aiNodes).toEqual([{ kind: 'llm', provider: 'openai', model: 'gpt-4.1', temperature: null, maxTokens: null, responseFormat: 'text',
      outputParser: false, retryOnFail: false, maxTries: null, waitBetweenTries: null }]);
    expect(f.prompts).toEqual([]);
    const json = JSON.stringify(f);
    for (const secret of ['sk-test', 'Bearer', 'hook-path', 'Authorization', 'api.openai.com']) expect(json).not.toContain(secret);
  });

  test('RAG fixture: agent, buffer memory, vector-store tool, two Qdrant stores, embeddings, chunking', () => {
    const f = facts('rag-docs-agent');
    expect(f.workflow.trigger).toMatchObject({ kind: 'chat', count: 2 }); // chat trigger beats the manual one
    expect(f.workflow.errorWorkflowSet).toBe(true);
    expect(f.agents).toEqual([{ toolCount: 1, toolKinds: { vector_store: 1 }, toolDescriptionChars: 71, toolDescriptionMax: 71,
      memoryKind: 'buffer_window', memoryWindow: 8, maxIterations: 6 }]);
    expect(f.rag).toEqual([
      { kind: 'qdrant', mode: 'retrieve', embeddingsModel: 'text-embedding-3-small', topK: 6, chunkSize: null, chunkOverlap: null },
      { kind: 'qdrant', mode: 'insert', embeddingsModel: 'text-embedding-3-large', topK: null, chunkSize: 800, chunkOverlap: 100 },
    ]);
    const llm = f.aiNodes.filter((a) => a.kind === 'llm');
    expect(llm.map((a) => [a.provider, a.model, a.temperature])).toEqual([['anthropic', 'claude-sonnet-4', 0.2], ['openai', 'gpt-4o-mini', null]]);
    expect(f.aiNodes.filter((a) => a.kind === 'embeddings')).toHaveLength(2);
    expect(f.aiNodes.filter((a) => a.kind === 'vector_store')).toHaveLength(2);
    expect(f.prompts[0]).toMatchObject({ sections: 2, bullets: 3, hasRole: true, hasTask: true, hasReasoning: true, constraints: 3 });
    expect(llm[0].maxTokens).toBe(1024);
  });

  test('community fixture: community nodes counted as `community`, retry settings and parser on the extractor', () => {
    const f = facts('community-node');
    expect(f.workflow.nodeTypes).toEqual({
      '@n8n/n8n-nodes-langchain.informationExtractor': 1, '@n8n/n8n-nodes-langchain.lmChatGoogleGemini': 1,
      community: 2, 'n8n-nodes-base.slack': 1, 'n8n-nodes-base.webhook': 1,
    });
    expect(f.workflow.trigger.kind).toBe('webhook');
    expect(f.workflow.depth).toBe(5);
    const [ext, lm] = f.aiNodes;
    expect(ext).toMatchObject({ kind: 'classifier', provider: 'google', model: 'gemini-2.5-flash', outputParser: true, retryOnFail: true, maxTries: 3, waitBetweenTries: 2000 });
    expect(lm).toMatchObject({ kind: 'llm', temperature: 0, retryOnFail: false });
    const json = JSON.stringify(f);
    for (const name of ['acme', 'Acme', 'northwind', 'Northwind', 'finance-alerts']) expect(json).not.toContain(name);
  });

  test('a poll trigger, a loop, a merge and a disabled node', () => {
    const wf = {
      nodes: [
        { name: 'Poll', type: 'n8n-nodes-base.gmailTrigger', parameters: { pollTimes: { item: [{ mode: 'everyX', value: 5, unit: 'minutes' }] } } },
        { name: 'Loop', type: 'n8n-nodes-base.splitInBatches', parameters: {} },
        { name: 'A', type: 'n8n-nodes-base.noOp', parameters: {} },
        { name: 'B', type: 'n8n-nodes-base.noOp', parameters: {}, disabled: true },
        { name: 'Join', type: 'n8n-nodes-base.merge', parameters: {} },
        { name: 'Sub', type: 'n8n-nodes-base.executeWorkflow', parameters: {} },
      ],
      connections: {
        Poll: { main: [[{ node: 'Loop', type: 'main', index: 0 }]] },
        Loop: { main: [[{ node: 'A', type: 'main', index: 0 }, { node: 'B', type: 'main', index: 0 }]] },
        A: { main: [[{ node: 'Join', type: 'main', index: 0 }, { node: 'Loop', type: 'main', index: 0 }]] },
        B: { main: [[{ node: 'Join', type: 'main', index: 1 }]] },
        Join: { main: [[{ node: 'Sub', type: 'main', index: 0 }]] },
      },
    } as any;
    const f = extractFeatures(wf, scanWorkflow(wf), CTX);
    expect(f.workflow).toMatchObject({ loopCount: 1, disabledCount: 1, mergeCount: 2, branchCount: 2, subWorkflowCalls: 1, size: 'none', depth: 5 });
    expect(f.workflow.trigger).toEqual({ kind: 'poll', count: 1, intervalMinutes: null, pollMinutes: 5 });
    expect(classAFactsSchema.safeParse(f).success).toBe(true);
  });

  test('a routing step before the model is a lever; a dedupe step too', () => {
    const wf = {
      nodes: [
        { name: 'T', type: 'n8n-nodes-base.scheduleTrigger', parameters: {} },
        { name: 'Dedupe', type: 'n8n-nodes-base.removeDuplicates', parameters: {} },
        { name: 'Route', type: 'n8n-nodes-base.switch', parameters: {} },
        { name: 'Ask', type: '@n8n/n8n-nodes-langchain.chainLlm', parameters: { text: 'hi' } },
      ],
      connections: { T: { main: [[{ node: 'Dedupe', type: 'main', index: 0 }]] }, Dedupe: { main: [[{ node: 'Route', type: 'main', index: 0 }]] },
        Route: { main: [[{ node: 'Ask', type: 'main', index: 0 }]] } },
    } as any;
    expect(extractFeatures(wf, scanWorkflow(wf), CTX).workflow.levers).toMatchObject({ routing: true, dedupe: true, filterBeforeAi: true });
  });
});

describe('scan outcome (section C) and context', () => {
  test('entered runs per month drive the estimate; payback and context are recorded', () => {
    const f = facts('demo-1-before', { runsPerMonth: 20000, currency: 'EUR', page: 'portal', source: 'upload', country: 'ES' });
    expect(f.outcome).toMatchObject({ runsPerMonth: 20000, runsSource: 'entered', currency: 'EUR', page: 'portal', source: 'upload', country: 'ES' });
    expect(f.outcome.nowPerMonth!).toBeGreaterThan(100);
    expect(f.outcome.paybackWeeks).not.toBeNull();
    expect(f.outcome.savings.map((s) => s.rule)).toEqual(['large-model', 'tool-push', 'many-tools']);
  });
  test('the payback uses the site prices passed in (plan 4, Task 2)', () => {
    const base = facts('demo-1-before', { runsPerMonth: 20000 });
    const dear = structuredClone(DEFAULT_SETTINGS.prices);
    dear.M.USD = DEFAULT_SETTINGS.prices.M.USD * 2;
    const f = facts('demo-1-before', { runsPerMonth: 20000, sitePrices: dear });
    expect(f.outcome.paybackWeeks!).toBeCloseTo(base.outcome.paybackWeeks! * 2, 0);
  });
  test('a country that is not an ISO-like code is dropped', () => {
    expect(facts('demo-3-before', { country: 'Spain' }).outcome.country).toBeNull();
    expect(facts('demo-3-before', { country: 'es' }).outcome.country).toBeNull();
    expect(facts('demo-3-before').outcome.source).toBe('anonymous');
  });
});

describe('prompt structure (section B)', () => {
  test('a prompt with an email, a URL and a company name yields features only', () => {
    const text = 'You are the assistant of Globex Corporation. Never email jane.doe@globex.com. ' +
      'See https://intranet.globex.com/policy?id=42 for the policy.\nDo not share it. Reply with JSON only: {"answer": "..."}';
    const p = promptFeatures(text);
    expect(p).toMatchObject({ hasRole: true, constraints: 2, hasOutputFormat: true, hasJsonSchema: true, variables: 0, staticShare: 1, language: 'en' });
    expect(p.chars).toBe(text.length);
    const json = JSON.stringify(p);
    for (const leak of ['Globex', 'globex', 'jane', 'doe', 'intranet', 'policy', 'http']) expect(json).not.toContain(leak);
    // and the same inside a workflow
    const wf = { nodes: [{ name: 'Globex agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { text: '={{ $json }}', options: { systemMessage: text } } }], connections: {} } as any;
    const f = extractFeatures(wf, scanWorkflow(wf), CTX);
    const out = JSON.stringify(f);
    for (const leak of ['Globex', 'globex', 'jane', 'intranet', 'policy']) expect(out).not.toContain(leak);
    expect(f.prompts[0]).toMatchObject({ hasRole: true, variables: 1, wholeItem: true, nodeKind: 'agent' });
    expect(classAFactsSchema.safeParse(f).success).toBe(true);
  });
  test('structure counts: headings, bullets, examples, JSON schema, whole-item injection', () => {
    const text = '=# Role\nYou are a classifier.\n## Output\n- one\n- two\n* three\n1. four\nExample 1:\nInput: a\nOutput: b\n<example>x</example>\n' +
      'Answer with {"type": "object"} for {{ $json }} and {{ $json.a }}.';
    const p = promptFeatures(text);
    expect(p).toMatchObject({ sections: 3 /* two headings and one <example> block */, bullets: 4, examples: 2, hasJsonSchema: true, wholeItem: true, variables: 2, hasRole: true });
    expect(p.staticShare).toBeLessThan(1);
  });
  test('empty prompt', () => {
    expect(promptFeatures('')).toMatchObject({ chars: 0, estTokens: 0, staticShare: 0, variables: 0, language: 'other', hasRole: false });
  });
  test('language guess from stop words', () => {
    expect(guessLanguage('Please classify the ticket and answer with the category for the customer')).toBe('en');
    expect(guessLanguage('Eres un asistente que debe responder a los clientes con una respuesta clara para el equipo, pero sin más detalles')).toBe('es');
    expect(guessLanguage('Du bist ein Assistent und sollst die Anfrage nicht ohne Grund an das Team weitergeben, auch wenn sie dringend ist')).toBe('de');
    expect(guessLanguage('Vous êtes un assistant qui doit répondre aux clients dans les délais, pour que la réponse soit claire et utile')).toBe('fr');
    expect(guessLanguage('Você é um assistente que deve responder aos clientes com uma resposta clara, não muito longa, para os usuários')).toBe('pt');
    expect(guessLanguage('Sei un assistente che deve rispondere ai clienti con una risposta chiara, non troppo lunga, per gli utenti sono felici')).toBe('it');
    expect(guessLanguage('Ти асистент, який має відповідати клієнтам, що пишуть до підтримки, для того щоб це було зрозуміло')).toBe('uk');
    expect(guessLanguage('Ты помощник, который должен отвечать клиентам, что это нужно, если они пишут, для того чтобы ы эти ответы')).toBe('ru');
    expect(guessLanguage('ok')).toBe('other');
    expect(guessLanguage('zzz qqq www xxx yyy')).toBe('other');
  });
  test('the same prompt in two nodes is counted as a duplicate', () => {
    const node = (name: string) => ({ name, type: '@n8n/n8n-nodes-langchain.chainLlm', parameters: { text: 'Summarize this text for the weekly digest.' } });
    const wf = { nodes: [node('A'), node('B'), { ...node('C'), parameters: { text: 'Something else entirely' } }], connections: {} } as any;
    expect(extractFeatures(wf, scanWorkflow(wf), CTX).prompts.map((p) => p.duplicates)).toEqual([1, 1, 0]);
  });
});

describe('hashes', () => {
  test('content hash ignores secrets, names and ids and changes with the structure', () => {
    const wf = load('demo-2-before');
    const a = extractFeatures(wf, scanWorkflow(wf), CTX).hashes.content;
    const renamed = { ...wf, name: 'Another name', id: 'zzz' };
    expect(extractFeatures(renamed, scanWorkflow(renamed), CTX).hashes.content).toBe(a);
    const withCreds = JSON.parse(JSON.stringify(wf));
    withCreds.nodes[3].credentials = { openAiApi: { id: '99', name: 'Secret key name' } };
    expect(extractFeatures(withCreds, scanWorkflow(withCreds), CTX).hashes.content).toBe(a);
    const edited = JSON.parse(JSON.stringify(wf));
    edited.nodes[4].parameters.contextWindowLength = 6;
    expect(extractFeatures(edited, scanWorkflow(edited), CTX).hashes.content).not.toBe(a);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });
  test('the instance hash exists only with an instanceId, and the id itself never appears', () => {
    expect(facts('demo-1-before').hashes.instance).toBeNull();
    const f = facts('rag-docs-agent');
    const id = load('rag-docs-agent').meta!.instanceId as string;
    expect(f.hashes.instance).toMatch(/^[0-9a-f]{64}$/);
    expect(f.hashes.instance).not.toBe(sha256Hex(id)); // domain-separated
    expect(JSON.stringify(f)).not.toContain(id);
  });
});

describe('determinism and sanitizing', () => {
  test.each(FIXTURES)('%s: same input, same output', (name) => {
    expect(JSON.stringify(facts(name))).toBe(JSON.stringify(facts(name)));
  });
  test.each(FIXTURES.filter((n) => n !== 'rag-docs-agent'))(
    '%s: features of the raw export equal those of its sanitized copy', (name) => {
      const wf = load(name);
      const san = sanitizeWorkflow(wf);
      expect(extractFeatures(san, scanWorkflow(san), CTX)).toEqual(extractFeatures(wf, scanWorkflow(wf), CTX));
    });
  test('what the sanitizer drops (error workflow, instance id) is absent from the sanitized copy', () => {
    const wf = load('rag-docs-agent');
    const san = extractFeatures(sanitizeWorkflow(wf), scanWorkflow(sanitizeWorkflow(wf)), CTX);
    expect(san.workflow.errorWorkflowSet).toBe(false);
    expect(san.hashes.instance).toBeNull();
    expect(san.hashes.content).toBe(facts('rag-docs-agent').hashes.content);
  });
  test('the input workflow is not changed', () => {
    const wf = load('rag-docs-agent');
    const before = JSON.stringify(wf);
    extractFeatures(wf, scanWorkflow(wf), CTX);
    expect(JSON.stringify(wf)).toBe(before);
  });
});

// ---- privacy walk and the schema ------------------------------------------------------------
type Leaf = { path: (string | number)[]; value: unknown };
function leaves(v: unknown, path: (string | number)[] = [], out: Leaf[] = []): Leaf[] {
  if (Array.isArray(v)) v.forEach((x, i) => leaves(x, [...path, i], out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) leaves(x, [...path, k], out);
  else if (v !== null) out.push({ path, value: v });
  return out;
}
function mutated(f: ClassAFacts, path: (string | number)[], value: unknown): unknown {
  const copy = JSON.parse(JSON.stringify(f));
  let o = copy;
  for (const k of path.slice(0, -1)) o = o[k];
  o[path[path.length - 1]] = value;
  return copy;
}

describe('classAFactsSchema', () => {
  test.each(FIXTURES)('accepts the features of %s', (name) => {
    const r = classAFactsSchema.safeParse(JSON.parse(JSON.stringify(facts(name))));
    expect(r).toEqual({ success: true, data: expect.anything() });
  });
  test('parse returns the data and throws on a bad one', () => {
    const f = facts('demo-1-before');
    expect(classAFactsSchema.parse(JSON.parse(JSON.stringify(f)))).toEqual(f);
    expect(() => classAFactsSchema.parse({ ...f, extra: 1 })).toThrow();
  });
  test('every string in the output is an enum member or a fixed pattern: free text is rejected at every string position', () => {
    for (const name of ['demo-1-before', 'rag-docs-agent', 'community-node', 'ai-with-secrets']) {
      const f = facts(name, { currency: 'USD', page: 'home', country: 'DE' });
      const strings = leaves(f).filter((l) => typeof l.value === 'string');
      expect(strings.length).toBeGreaterThan(10);
      for (const l of strings) {
        for (const text of ['Acme Corp, jane@acme.io https://acme.io', 'AcmeCorp', 'JaneDoe5551234567', 'n8n-nodes-base.JaneDoeAcmeCorpPhone5551234567']) {
          const r = classAFactsSchema.safeParse(mutated(f, l.path, text));
          expect(r.success, `string at ${l.path.join('.')} accepted ${text}`).toBe(false);
        }
      }
    }
  });
  test('free text as a key is rejected in every record', () => {
    const f = JSON.parse(JSON.stringify(facts('rag-docs-agent')));
    f.workflow.nodeTypes['Acme Corp'] = 1;
    expect(classAFactsSchema.safeParse(f).success).toBe(false);
    const g = JSON.parse(JSON.stringify(facts('demo-1-before')));
    g.agents[0].toolKinds['lookup_customer'] = 1;
    expect(classAFactsSchema.safeParse(g).success).toBe(false);
    const h = JSON.parse(JSON.stringify(facts('ai-with-secrets')));
    h.directLlm['api.openai.com'] = 1;
    expect(classAFactsSchema.safeParse(h).success).toBe(false);
    const n = JSON.parse(JSON.stringify(facts('demo-1-before')));
    n.outcome.notes['Check: something'] = 1;
    expect(classAFactsSchema.safeParse(n).success).toBe(false);
  });
  test('wrong types, NaN, Infinity and negative numbers are rejected at every number and boolean position', () => {
    const f = facts('rag-docs-agent', { runsPerMonth: 100, currency: 'USD' });
    const nums = leaves(f).filter((l) => typeof l.value === 'number');
    const bools = leaves(f).filter((l) => typeof l.value === 'boolean');
    expect(nums.length).toBeGreaterThan(30);
    for (const l of nums) for (const bad of [-1, NaN, Infinity, -Infinity, '3', true])
      expect(classAFactsSchema.safeParse(mutated(f, l.path, bad)).success, `${l.path.join('.')} = ${String(bad)}`).toBe(false);
    for (const l of bools) for (const bad of ['true', 1, 0, null])
      expect(classAFactsSchema.safeParse(mutated(f, l.path, bad)).success, `${l.path.join('.')}`).toBe(false);
  });
  test('counts must be integers; shares must be at most 1', () => {
    const f = facts('demo-1-before');
    expect(classAFactsSchema.safeParse(mutated(f, ['workflow', 'nodeCount'], 1.5)).success).toBe(false);
    expect(classAFactsSchema.safeParse(mutated(f, ['prompts', 0, 'staticShare'], 1.01)).success).toBe(false);
    expect(classAFactsSchema.safeParse(mutated(f, ['prompts', 0, 'chars'], 1e13)).success).toBe(false);
  });
  test('unknown keys, missing keys and wrong containers are rejected', () => {
    const f = facts('demo-1-before');
    expect(classAFactsSchema.safeParse({ ...f, note: 'hello' }).success).toBe(false);
    expect(classAFactsSchema.safeParse({ ...f, workflow: { ...f.workflow, name: 'x' } }).success).toBe(false);
    expect(classAFactsSchema.safeParse({ ...f, aiNodes: [{ ...f.aiNodes[0], nodeName: 'x' }] }).success).toBe(false);
    const { hashes: _h, ...noHashes } = f;
    expect(classAFactsSchema.safeParse(noHashes).success).toBe(false);
    expect(classAFactsSchema.safeParse(null).success).toBe(false);
    expect(classAFactsSchema.safeParse([]).success).toBe(false);
    expect(classAFactsSchema.safeParse('facts').success).toBe(false);
    expect(classAFactsSchema.safeParse({ ...f, aiNodes: {} }).success).toBe(false);
    expect(classAFactsSchema.safeParse(JSON.parse(`{"__proto__": {"x": 1}, ${JSON.stringify(JSON.stringify(f)).length ? JSON.stringify(f).slice(1) : ''}`)).success).toBe(false);
  });
  test('a hash that is not 64 lowercase hex characters is rejected', () => {
    const f = facts('rag-docs-agent');
    for (const bad of ['abc', f.hashes.content!.toUpperCase(), f.hashes.content + '0', 'x'.repeat(64)])
      expect(classAFactsSchema.safeParse(mutated(f, ['hashes', 'content'], bad)).success).toBe(false);
  });
  test('oversize arrays and records are rejected', () => {
    const f = facts('demo-1-before');
    const node = f.aiNodes[0];
    expect(classAFactsSchema.safeParse({ ...f, aiNodes: Array(LIMITS.aiNodes).fill(node) }).success).toBe(true);
    expect(classAFactsSchema.safeParse({ ...f, aiNodes: Array(LIMITS.aiNodes + 1).fill(node) }).success).toBe(false);
    expect(classAFactsSchema.safeParse({ ...f, prompts: Array(LIMITS.prompts + 1).fill(f.prompts[0]) }).success).toBe(false);
    const types = Object.fromEntries(Array.from({ length: LIMITS.nodeTypes + 1 }, (_, i) => [`n8n-nodes-base.t${i}`, 1]));
    expect(classAFactsSchema.safeParse({ ...f, workflow: { ...f.workflow, nodeTypes: types } }).success).toBe(false);
  });
  test('the error message names the path and never the value', () => {
    const r = classAFactsSchema.safeParse(mutated(facts('demo-1-before'), ['aiNodes', 0, 'model'], 'SecretCompanyModel'));
    expect(r.success).toBe(false);
    if (!r.success) { expect(r.error).toContain('aiNodes[0].model'); expect(r.error).not.toContain('SecretCompanyModel'); }
  });
  test('a very large workflow is capped and still valid', () => {
    const nodes = Array.from({ length: 2600 }, (_, i) => ({ name: `n${i}`, type: i < 300 ? '@n8n/n8n-nodes-langchain.lmChatOpenAi' : `n8n-nodes-base.type${i}`, parameters: {} }));
    const wf = { nodes, connections: {} } as any;
    const f = extractFeatures(wf, scanWorkflow(wf), CTX);
    expect(f.aiNodes.length).toBe(LIMITS.aiNodes);
    expect(Object.keys(f.workflow.nodeTypes).length).toBeLessThanOrEqual(LIMITS.nodeTypes);
    expect(f.workflow.nodeCount).toBe(2600);
    expect(classAFactsSchema.safeParse(f).success).toBe(true);
  });
  test('JSON round trip keeps validity', () => {
    for (const name of FIXTURES) expect(classAFactsSchema.safeParse(JSON.parse(JSON.stringify(facts(name)))).success).toBe(true);
  });
  test('no node name, workflow name or prompt word of the fixtures appears in any facts', () => {
    for (const name of FIXTURES) {
      const wf = load(name);
      const out = JSON.stringify(facts(name));
      const words = [wf.name, ...wf.nodes.map((n) => n.name)].filter((w): w is string => typeof w === 'string' && w.length > 6);
      for (const w of words) expect(out, `${name}: ${w}`).not.toContain(w);
    }
  });
});

describe('closed lists (Ruling AH2)', () => {
  const withType = (type: string) => ({ nodes: [{ name: 'X', type, parameters: {} }], connections: {} } as any);
  const types = (type: string) => extractFeatures(withType(type), scanWorkflow(withType(type)), CTX).workflow.nodeTypes;
  test('the generated list holds the first-party types the scanner and the fixtures rely on', () => {
    expect(N8N_NODE_TYPES.length).toBeGreaterThan(400);
    const used = [...FILTERS, 'n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.webhook', 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.code',
      'n8n-nodes-base.formTrigger', 'n8n-nodes-base.manualTrigger', 'n8n-nodes-base.executeWorkflow', 'n8n-nodes-base.splitInBatches',
      'n8n-nodes-base.aggregate', 'n8n-nodes-base.merge', 'n8n-nodes-base.slack', 'n8n-nodes-base.gmailTrigger', 'n8n-nodes-base.rssFeedReadTrigger',
      ...['agent', 'agentTool', 'chainLlm', 'chainSummarization', 'chainRetrievalQa', 'informationExtractor', 'textClassifier', 'sentimentAnalysis',
        'lmChatOpenAi', 'lmChatAnthropic', 'lmChatGoogleGemini', 'embeddingsOpenAi', 'vectorStoreQdrant', 'toolCode', 'toolVectorStore',
        'memoryBufferWindow', 'chatTrigger', 'documentDefaultDataLoader', 'textSplitterRecursiveCharacterTextSplitter'].map((n) => `@n8n/n8n-nodes-langchain.${n}`)];
    for (const t of used) expect(NODE_TYPE_SET.has(t), t).toBe(true);
  });
  test('legacy nodes that old exports still contain stay in the list', () => {
    for (const t of ['n8n-nodes-base.function', 'n8n-nodes-base.functionItem', 'n8n-nodes-base.start', 'n8n-nodes-base.cron', 'n8n-nodes-base.interval'])
      expect(NODE_TYPE_SET.has(t), t).toBe(true);
  });
  test('first-party types are kept by name; others fall into three buckets, never by their own name', () => {
    expect(types('n8n-nodes-base.slack')).toEqual({ 'n8n-nodes-base.slack': 1 });
    expect(types('n8n-nodes-base.JaneDoeAcmeCorpPhone5551234567')).toEqual({ base_other: 1 });
    expect(types('@n8n/n8n-nodes-langchain.AcmeSecretNode')).toEqual({ langchain_other: 1 });
    expect(types('@n8n/some-other-package.thing')).toEqual({ langchain_other: 1 });
    expect(types('n8n-nodes-acme.ledger')).toEqual({ community: 1 });
    expect(types('JaneDoe5551234567')).toEqual({ community: 1 });
    const f = extractFeatures(withType('n8n-nodes-base.JaneDoeAcmeCorpPhone5551234567'), scanWorkflow(withType('x')), CTX);
    expect(JSON.stringify(f)).not.toContain('JaneDoe');
  });
  test('the validator takes list members and the three buckets only, as nodeTypes keys', () => {
    const f = JSON.parse(JSON.stringify(facts('demo-1-before')));
    for (const key of ['n8n-nodes-base.JaneDoeAcmeCorpPhone5551234567', 'AcmeCorp', 'n8n-nodes-base.', '@n8n/n8n-nodes-langchain.agentX']) {
      const g = JSON.parse(JSON.stringify(f)); g.workflow.nodeTypes[key] = 1;
      expect(classAFactsSchema.safeParse(g).success, key).toBe(false);
    }
    for (const key of ['base_other', 'langchain_other', 'community', 'n8n-nodes-base.slack']) {
      const g = JSON.parse(JSON.stringify(f)); g.workflow.nodeTypes[key] = 1;
      expect(classAFactsSchema.safeParse(g).success, key).toBe(true);
    }
  });
  test('scannerV and pricesV must be known versions', () => {
    const f = facts('demo-1-before');
    expect(SCANNER_VERSIONS).toContain(SCANNER_V);
    expect(PRICES_VERSIONS).toContain(PRICES_V);
    for (const bad of ['AcmeCorp', 'JaneDoe5551234567', '9.9', '']) {
      expect(classAFactsSchema.safeParse(mutated(f, ['scannerV'], bad)).success, bad).toBe(false);
      expect(classAFactsSchema.safeParse(mutated(f, ['pricesV'], bad)).success, bad).toBe(false);
    }
  });
});

describe('caps and integers (Ruling AH2)', () => {
  const wfWith = (over: { ai?: any; mem?: any; rag?: any; node?: any }) => ({
    nodes: [
      { name: 'Hook', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: [{ field: 'minutes', minutesInterval: 5 }] } } },
      { name: 'Agent', type: '@n8n/n8n-nodes-langchain.agent', parameters: { text: 'You are a helper. Answer the question.', options: { maxIterations: 1e9, ...over.ai } }, ...over.node },
      { name: 'Model', type: '@n8n/n8n-nodes-langchain.lmChatOpenAi', parameters: { model: 'gpt-4o', options: { temperature: 9, maxTokens: 1e12 } } },
      { name: 'Mem', type: '@n8n/n8n-nodes-langchain.memoryBufferWindow', parameters: { contextWindowLength: 99999, ...over.mem } },
      { name: 'VS', type: '@n8n/n8n-nodes-langchain.vectorStoreQdrant', parameters: { topK: 1e9, ...over.rag } },
    ],
    connections: {
      Hook: { main: [[{ node: 'Agent', type: 'main', index: 0 }]] },
      Model: { ai_languageModel: [[{ node: 'Agent', type: 'ai_languageModel', index: 0 }]] },
      Mem: { ai_memory: [[{ node: 'Agent', type: 'ai_memory', index: 0 }]] },
    },
  } as any);
  const run = (wf: any, ctx: Partial<FeatureContext> = {}) => extractFeatures(wf, scanWorkflow(wf), { ...CTX, ...ctx });
  test('values above a cap clamp to the cap, and the result is valid', () => {
    const f = run(wfWith({ node: { retryOnFail: true, maxTries: 1e9, waitBetweenTries: 1e9 } }), { runsPerMonth: 1e15 });
    expect(f.aiNodes.find((a) => a.kind === 'llm')).toMatchObject({ temperature: CAPS.temperature, maxTokens: CAPS.maxTokens });
    expect(f.aiNodes.find((a) => a.kind === 'agent')).toMatchObject({ maxTries: CAPS.maxTries, waitBetweenTries: CAPS.waitBetweenTries });
    expect(f.agents[0]).toMatchObject({ memoryWindow: CAPS.memoryWindow, maxIterations: CAPS.maxIterations });
    expect(f.rag[0].topK).toBe(CAPS.topK);
    expect(f.outcome.runsPerMonth).toBe(CAPS.runsPerMonth);
    expect(classAFactsSchema.safeParse(f).success).toBe(true);
  });
  test('the validator rejects a value one above each cap', () => {
    const f = run(wfWith({ node: { retryOnFail: true, maxTries: 3, waitBetweenTries: 1000 } }), { runsPerMonth: 100, currency: 'USD' });
    const cases: Array<[(string | number)[], number]> = [
      [['aiNodes', 1, 'temperature'], CAPS.temperature + 0.01], [['aiNodes', 1, 'maxTokens'], CAPS.maxTokens + 1],
      [['aiNodes', 0, 'maxTries'], CAPS.maxTries + 1], [['aiNodes', 0, 'waitBetweenTries'], CAPS.waitBetweenTries + 1],
      [['agents', 0, 'memoryWindow'], CAPS.memoryWindow + 1], [['agents', 0, 'maxIterations'], CAPS.maxIterations + 1],
      [['rag', 0, 'topK'], CAPS.topK + 1], [['prompts', 0, 'chars'], CAPS.promptChars + 1], [['prompts', 0, 'estTokens'], CAPS.promptChars + 1],
      [['outcome', 'runsPerMonth'], CAPS.runsPerMonth + 1], [['workflow', 'trigger', 'intervalMinutes'], CAPS.intervalMinutes + 1],
      [['workflow', 'trigger', 'pollMinutes'], CAPS.intervalMinutes + 1],
    ];
    for (const [path, v] of cases) {
      const base = mutated(f, path, 1); // the path exists and is valid at a sane value
      expect(classAFactsSchema.safeParse(base).success, `${path.join('.')} sane`).toBe(true);
      expect(classAFactsSchema.safeParse(mutated(f, path, v)).success, `${path.join('.')} above cap`).toBe(false);
    }
  });
  test('prompt rows point at their AI node, and the index must exist', () => {
    const f = facts('rag-docs-agent');
    expect(f.prompts[0].aiNodeIndex).toBe(f.aiNodes.findIndex((a) => a.kind === 'agent'));
    expect(f.aiNodes[f.prompts[0].aiNodeIndex].kind).toBe(f.prompts[0].nodeKind);
    expect(classAFactsSchema.safeParse(mutated(f, ['prompts', 0, 'aiNodeIndex'], f.aiNodes.length)).success).toBe(false);
    expect(classAFactsSchema.safeParse(mutated(f, ['prompts', 0, 'aiNodeIndex'], -1)).success).toBe(false);
    expect(classAFactsSchema.safeParse(mutated(f, ['prompts', 0, 'aiNodeIndex'], 0.5)).success).toBe(false);
    for (const name of FIXTURES) for (const p of facts(name).prompts) expect(p.aiNodeIndex).toBeGreaterThanOrEqual(0);
  });
  test('intOrNull: numbers and numeric strings round and clamp; everything else is null', () => {
    expect([intOrNull('12', 100), intOrNull(' 7 ', 100), intOrNull(2.5, 100), intOrNull(1e300, 50), intOrNull(0, 5), intOrNull('2.4', 9)]).toEqual([12, 7, 3, 50, 0, 2]);
    for (const bad of ['={{ 20 }}', -3, '-3', 'abc', NaN, Infinity, null, undefined, {}, [], true, '1e9', '']) expect(intOrNull(bad, 100), String(bad)).toBeNull();
  });
  test('a string, expression or decimal window and token limit give valid integers or null', () => {
    for (const [w, want] of [['12', 12], ['={{ 20 }}', null], [2.5, 3], [-3, null]] as const) {
      const f = run(wfWith({ mem: { contextWindowLength: w } }));
      expect(f.agents[0].memoryWindow, String(w)).toBe(want);
      expect(classAFactsSchema.safeParse(f).success).toBe(true);
    }
  });
});

// A seeded random walk over numeric parameters: whatever a real export holds, the facts must validate,
// or an anonymous scan's row would be lost.
describe('property: any numeric junk in a workflow still gives valid facts', () => {
  const seed = (a: number) => () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const JUNK: unknown[] = ['12', '={{ 20 }}', 2.5, -3, 1e300, 'abc', NaN, Infinity, -Infinity, null, {}, [], true, '-5', '1e9', ' 7 ', 0, '0', 1e9, 99999999999, '2.5', -0.0001, 0.4];
  const KEYS = ['temperature', 'maxTokens', 'maxTokensToSample', 'contextWindowLength', 'topK', 'chunkSize', 'chunkOverlap', 'maxIterations', 'minutesInterval', 'hoursInterval', 'interval'];
  const scramble = (v: unknown, rnd: () => number): unknown => {
    if (Array.isArray(v)) return v.map((x) => scramble(x, rnd));
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scramble(x, rnd)]));
    return typeof v === 'number' && rnd() < 0.6 ? JUNK[Math.floor(rnd() * JUNK.length)] : v;
  };
  test.each(FIXTURES)('%s', (name) => {
    const rnd = seed(name.length * 7919);
    let checked = 0;
    for (let i = 0; i < 40; i++) {
      const wf: any = scramble(load(name), rnd);
      for (const n of wf.nodes) {
        n.parameters ??= {};
        const o = (n.parameters.options ??= {});
        for (const k of KEYS) if (rnd() < 0.4) (rnd() < 0.5 ? n.parameters : o)[k] = JUNK[Math.floor(rnd() * JUNK.length)];
        if (rnd() < 0.3) { n.retryOnFail = true; n.maxTries = JUNK[Math.floor(rnd() * JUNK.length)]; n.waitBetweenTries = JUNK[Math.floor(rnd() * JUNK.length)]; }
        if (rnd() < 0.2) n.typeVersion = JUNK[Math.floor(rnd() * JUNK.length)];
      }
      let scan;
      try { scan = scanWorkflow(wf); } catch { continue; } // the scanner itself failing is not this test's subject
      const runs = rnd() < 0.5 ? (JUNK[Math.floor(rnd() * JUNK.length)] as number) : undefined;
      const f = extractFeatures(wf, scan, { ...CTX, runsPerMonth: runs });
      const r = classAFactsSchema.safeParse(JSON.parse(JSON.stringify(f)));
      expect(r.success, r.success ? '' : `${name} #${i}: ${r.error}`).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(20);
  });
});
