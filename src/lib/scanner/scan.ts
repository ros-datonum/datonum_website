// Datonum n8n cost scanner, prototype v0.3.
// Pure function: workflow JSON in, findings out. No network, runs in the browser.
// scanWorkflow(wf) -> { aiRootNodes, sizePoints, size, roots: [...], hotspots: [...], notes: [...] }
// sizePoints is the AI node count the site shows and prices by; aiRootNodes counts AI steps only.
import { priceOf, SMALL_ALTERNATIVE, type Provider } from './prices';
import { DEFAULT_SETTINGS, sizeFor, type Settings } from '../settings';

type SizeLimits = Settings['sizeLimits'];

export interface N8nNode {
  id?: string;
  name: string;
  type: string;
  typeVersion?: number;
  position?: number[];
  disabled?: boolean;
  parameters?: Record<string, any>;
  credentials?: Record<string, unknown>;
  [k: string]: unknown;
}
export interface N8nConnection { node: string; type?: string; index?: number }
export interface N8nWorkflow {
  id?: string;
  name?: string;
  nodes: N8nNode[];
  connections?: Record<string, Record<string, Array<N8nConnection[] | null> | null>>;
  pinData?: unknown;
  [k: string]: unknown;
}
export type RuleId = 'large-model' | 'tool-push' | 'many-tools' | 'long-memory' | 'fast-schedule' | 'reprocess';
export type NoteRuleId = 'reprocess-check' | 'no-filter' | 'sub-workflow';
export type Size = 'S' | 'M' | 'L' | 'custom';
export interface Hotspot { rule: RuleId; node: string; target?: string; effect: 'high' | 'medium'; found: string; fix: string }
export interface Note { rule: NoteRuleId; node: string; found: string; fix: string }
export interface RootInfo {
  name: string; type: string; model: string; prompt: string; tools: number; toolTokens: number; window: number;
  labelTask: boolean; runsPerMonth: number | null; subNodes: string[];
}
export interface ScanResult {
  aiRootNodes: number; sizePoints: number; size: Size | null; roots: RootInfo[]; hotspots: Hotspot[]; notes: Note[];
}

// Known rules versions, oldest first: append on every change of the rules; the last one is current.
// The class-A validator accepts only these.
export const SCANNER_VERSIONS = ['0.3'] as const;
export const SCANNER_V: string = SCANNER_VERSIONS[SCANNER_VERSIONS.length - 1];
export const LC = '@n8n/n8n-nodes-langchain.';
// Root AI nodes: each one sends model calls per item.
const AI_ROOT = ['agent', 'agentTool', 'chainLlm', 'chainSummarization', 'chainRetrievalQa', 'informationExtractor',
  'textClassifier', 'sentimentAnalysis', 'openAi', 'anthropic', 'googleGemini', 'mistralAi', 'ollama', 'perplexity'];
const DIRECT_BASE = ['n8n-nodes-base.openAi', 'n8n-nodes-base.mistralAi', 'n8n-nodes-base.perplexity'];
// Fallback when a model is not in the price table.
const LARGE_MODEL = /(gpt-4\.1(?!-(mini|nano))|gpt-4o(?!-mini)|gpt-4-turbo|gpt-5(?!-(mini|nano))|\bo1\b|\bo3\b(?!-mini)|claude-(3-)?opus|claude-.*sonnet|sonnet|opus|gemini-.*pro|mistral-large|llama-3.*-70b|405b)/i;
const SMALL_MODEL = /(mini|nano|haiku|flash|small|8b|gemma)/i;
// Prompts that ask for a short, fixed answer: a label, a yes/no, a score.
// A short, fixed answer: an explicit output format, not just the word "category" somewhere in a long prompt.
const LABEL_PROMPT = /(yes\/no|yes or no|true or false|one word|single word|only the (category|label|word|number)|[A-Z]{3,}=<|CATEGORY=|PRIORITY=|score from \d|rate from \d|return only (the|a|one)|answer only with|respond (only )?with (one|a single|only))/i;
const CLASSIFY_SHORT = /(classif|categori[sz]e|label|sentiment)/i;
// Instructions that make an agent call more tools than the task needs.
const TOOL_PUSH = /(always (use|check|call|consult)|be thorough|check (one more|every|all|each) (source|tool)|use (all|every|each) (of the |available )?tools?|it is better to check|before (answering|deciding|you answer)[^.]{0,40}(use|check|consult|call))/i;
// A model counts as large for a short answer when it costs 4x or more than the provider's small option.
function isLarge(name: string): boolean {
  const p = priceOf(name);
  if (!p) return LARGE_MODEL.test(name) && !SMALL_MODEL.test(name);
  const alt = priceOf(SMALL_ALTERNATIVE[p.provider]);
  return p.input >= 4 * alt!.input;
}
export const FILTERS = ['n8n-nodes-base.if', 'n8n-nodes-base.filter', 'n8n-nodes-base.switch', 'n8n-nodes-base.limit',
  'n8n-nodes-base.removeDuplicates', 'n8n-nodes-base.compareDatasets'];
const DEDUPE_TRIGGERS = ['n8n-nodes-base.rssFeedReadTrigger', 'n8n-nodes-base.gmailTrigger', 'n8n-nodes-base.googleSheetsTrigger'];
const SCHEDULE = ['n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.cron', 'n8n-nodes-base.interval'];

export const short = (t: string) => t.startsWith(LC) ? t.slice(LC.length) : t;
// HTTP Request nodes that call a model API directly also count.
export const LLM_HOST = /(api\.openai\.com|api\.anthropic\.com|openrouter\.ai|generativelanguage\.googleapis\.com|api\.mistral\.ai|api\.groq\.com|api\.deepseek\.com|api\.perplexity\.ai|api\.together\.xyz|api\.fireworks\.ai|api\.cohere\.(ai|com)|openai\.azure\.com)/i;
export const isHttpLlm = (n: N8nNode) => n.type === 'n8n-nodes-base.httpRequest' && LLM_HOST.test(String(n.parameters?.url || ''));
export const isRoot = (n: N8nNode) => (n.type.startsWith(LC) && AI_ROOT.includes(short(n.type))) || DIRECT_BASE.includes(n.type) || isHttpLlm(n);
const text = (v: any): string => typeof v === 'string' ? v : (v && typeof v === 'object') ? Object.values(v).map(text).join('\n') : '';
// `model` (OpenAI, Anthropic, ...), `modelId` (resource locator on newer nodes), `modelName` (Google Gemini / Vertex chat models).
export const modelName = (n: N8nNode): string => {
  const m = n.parameters?.model ?? n.parameters?.modelId ?? n.parameters?.modelName;
  return typeof m === 'string' ? m : (m?.value ?? m?.cachedResultName ?? '');
};

export function graph(wf: N8nWorkflow) {
  const byName = Object.fromEntries(wf.nodes.map(n => [n.name, n]));
  const main: Record<string, string[]> = {}, into: Record<string, Record<string, string[]>> = {};          // main: src -> [dst]; into[dst][type] = [src]
  // Malformed exports (a null or a string where a list belongs) are skipped, not thrown on.
  const conns = wf.connections && typeof wf.connections === 'object' ? wf.connections : {};
  for (const [src, outs] of Object.entries(conns)) {
    if (!outs || typeof outs !== 'object') continue;
    for (const [type, arr] of Object.entries(outs)) {
      if (!Array.isArray(arr)) continue;
      for (const c of arr.flatMap((slot) => (Array.isArray(slot) ? slot : [])) as Array<N8nConnection | null>) {
        if (!c || typeof c !== 'object' || typeof c.node !== 'string' || !byName[c.node]) continue;
        if (type === 'main') (main[src] ||= []).push(c.node);
        ((into[c.node] ||= {})[type] ||= []).push(src);
      }
    }
  }
  const parents: Record<string, string[]> = {};
  for (const [s, ds] of Object.entries(main)) for (const d of ds) (parents[d] ||= []).push(s);
  return { byName, main, into, parents };
}
// All main-path ancestors of a node, nearest first.
type Graph = ReturnType<typeof graph>;
function ancestors(g: Graph, name: string): N8nNode[] {
  const seen = new Set<string>(), out: string[] = [], q = [...(g.parents[name] || [])];
  while (q.length) { const n = q.shift()!; if (seen.has(n)) continue; seen.add(n); out.push(n); q.push(...(g.parents[n] || [])); }
  return out.map(n => g.byName[n]);
}
export function runsPerMonth(n: N8nNode): number {
  const iv = n.parameters?.rule?.interval || [];
  let best = 0;
  for (const r of iv) {
    const f = r.field || 'days';
    const per = ({ seconds: 2592000 / (r.secondsInterval || 30), minutes: 43200 / (r.minutesInterval || 5), hours: 720 / (r.hoursInterval || 1),
      days: 30 / (r.daysInterval || 1), weeks: 4.3, months: 1 } as Record<string, number>)[f];
    if (f === 'cronExpression') { const e = (r.expression || '').trim().split(/\s+/); if (e[0] === '*' || e[0] === '*/1') best = Math.max(best, 43200); }
    if (per) best = Math.max(best, per);
  }
  if (n.type === 'n8n-nodes-base.interval') best = Math.max(best, 2592000 / ((n.parameters?.interval || 1) * (({ minutes: 60, hours: 3600 } as Record<string, number>)[n.parameters?.unit] || 1)));
  return Math.round(best);
}

/** `limits`: the size limits the size is read from (the settings' `sizeLimits`; the API passes the live ones). */
export function scanWorkflow(wf: N8nWorkflow, limits: SizeLimits = DEFAULT_SETTINGS.sizeLimits): ScanResult {
  const g = graph(wf), hotspots: Hotspot[] = [], notes: Note[] = [];
  const roots = wf.nodes.filter(isRoot).filter(n => !n.disabled);
  const sub = (n: N8nNode, t: string) => (g.into[n.name]?.[t] || []).map(x => g.byName[x]);

  // AI nodes, the size unit (PRODUCT.md): each root AI node (AI step), its models, its memory, and one
  // for its tool set. `aiRootNodes` counts the AI steps alone; every user-visible count uses this one.
  let points = 0;
  for (const r of roots) {
    points += 1;
    points += sub(r, 'ai_languageModel').length;
    points += sub(r, 'ai_memory').length;
    if (sub(r, 'ai_tool').length) points += 1;
  }
  const size: Size | null = sizeFor(points, limits);

  for (const r of roots) {
    const models = sub(r, 'ai_languageModel');
    const prompt = text(r.parameters?.text) + '\n' + text(r.parameters?.options?.systemMessage) + '\n' + text(r.parameters?.messages);
    const tools = sub(r, 'ai_tool');
    const toolChars = tools.reduce((a, t) => a + (t.parameters?.description || t.parameters?.toolDescription || '').length, 0);
    const sysChars = (r.parameters?.options?.systemMessage || '').length;
    const labelTask = ['textClassifier', 'sentimentAnalysis', 'informationExtractor'].includes(short(r.type)) || LABEL_PROMPT.test(prompt) || (CLASSIFY_SHORT.test(prompt) && prompt.length < 600);

    // 1. Large model on a simple task
    const modelNodes = models.length ? models : (isHttpLlm(r) ? [r] : []);
    for (const m of modelNodes) {
      const name = modelName(m) || modelName(r) || (isHttpLlm(m) ? (/"model"\s*:\s*"([^"]+)"/.exec(String(m.parameters?.jsonBody || m.parameters?.body || '')) || [])[1] || '' : '');
      if (labelTask && isLarge(name))
        hotspots.push({ rule: 'large-model', node: m.name, target: r.name, effect: 'high',
          found: `${name} for a short fixed answer`, fix: `Use a small model such as ${SMALL_ALTERNATIVE[priceOf(name)?.provider as Provider] || 'a mini or flash-lite model'} for the label; keep a large one only where the answer is long or open.` });
    }
    // 2b. Instructions that push extra tool calls
    if (short(r.type) === 'agent' && tools.length >= 2 && TOOL_PUSH.test(prompt))
      hotspots.push({ rule: 'tool-push', node: r.name, effect: 'medium',
        found: `the instructions ask the agent to call tools even when it doesn't need them: "${(TOOL_PUSH.exec(prompt) || [''])[0]}"`,
        fix: 'Tell the agent when a tool is needed, not to check everything.' });
    // 2. Agent with many tools
    // Each tool also sends its name and input schema: about 30 tokens even with an empty description (measured on the lab demos, Dec 2026).
    const tok = Math.round((toolChars + sysChars) / 4) + tools.length * 30;
    if (short(r.type) === 'agent' && ((tools.length >= 4 && tok >= 600) || toolChars >= 1500)) {
      hotspots.push({ rule: 'many-tools', node: r.name, effect: tools.length >= 6 || tok >= 800 ? 'high' : 'medium',
        found: `${tools.length} tools; tool descriptions and instructions add about ${tok.toLocaleString('en-US')} tokens to every agent step`,
        fix: labelTask ? 'This step returns a label: a single model call with no tools does the same job.' : 'Keep only the tools this step needs and shorten their descriptions.' });
    }
    // 3. Long chat memory
    for (const mem of sub(r, 'ai_memory')) {
      const win = mem.parameters?.contextWindowLength;
      const key = mem.parameters?.sessionKey;
      const fixedKey = mem.parameters?.sessionIdType === 'customKey' && typeof key === 'string' && !key.trim().startsWith('=');
      if ((win ?? 5) > 10 || fixedKey)
        hotspots.push({ rule: 'long-memory', node: mem.name, effect: (win ?? 5) >= 30 || fixedKey ? 'high' : 'medium',
          found: [win > 10 ? `window of ${win} past exchanges` : '', fixedKey ? 'one session key shared by every conversation' : ''].filter(Boolean).join('; '),
          fix: 'One session per conversation and a window of about 6 exchanges.' });
    }
  }

  // Paths from each trigger to each root AI node
  const triggers = wf.nodes.filter(n => /trigger|cron|interval/i.test(n.type) && !n.disabled);
  for (const r of roots) {
    const anc = ancestors(g, r.name);
    const trig = anc.find(n => triggers.includes(n));
    if (!trig) continue;
    const between = anc.slice(0, anc.indexOf(trig));
    const hasFilter = between.some(n => FILTERS.includes(n.type));
    const hasDedupe = between.some(n => n.type === 'n8n-nodes-base.removeDuplicates' ||
      (n.type === 'n8n-nodes-base.code' && /\$getWorkflowStaticData|getWorkflowStaticData/.test(n.parameters?.jsCode || '')) ||
      (n.type === 'n8n-nodes-base.code' && /lastRun|since|updated_after|created_after/i.test(n.parameters?.jsCode || '')))
      || DEDUPE_TRIGGERS.includes(trig.type);
    // Sources that return a growing list, so old items come back on every run.
    const ACCUM = (n: N8nNode) => n.type === 'n8n-nodes-base.rssFeedRead' ||
      (n.type === 'n8n-nodes-base.gmail' && /getAll/.test(n.parameters?.operation || '') && !/(readStatus|receivedAfter|unread)/.test(JSON.stringify(n.parameters?.filters || {}))) ||
      (['n8n-nodes-base.googleSheets', 'n8n-nodes-base.airtable', 'n8n-nodes-base.notion', 'n8n-nodes-base.postgres', 'n8n-nodes-base.mySql'].includes(n.type) &&
        /(read|getAll|search|select|list)/i.test(String(n.parameters?.operation || 'read')) && !/(filter|where|query)/i.test(JSON.stringify(n.parameters?.filtersUI || n.parameters?.where || n.parameters?.filters || '')));
    const listSource = between.some(ACCUM);
    const codeSource = between.find(n => n.type === 'n8n-nodes-base.code' || (n.type === 'n8n-nodes-base.httpRequest' && !isHttpLlm(n)));

    // 4. Fast schedule
    if (SCHEDULE.includes(trig.type)) {
      const runs = runsPerMonth(trig);
      if (runs > 2880) // more often than every 15 minutes
        hotspots.push({ rule: 'fast-schedule', node: trig.name, target: r.name, effect: runs >= 20000 ? 'high' : 'medium',
          found: `runs about ${runs.toLocaleString('en-US')} times a month and reaches ${r.name} each time`,
          fix: 'Match the schedule to how often the data really changes, or trigger on new data.' });
      // 5. Old items processed again
      if (!listSource && codeSource && !hasDedupe)
        notes.push({ rule: 'reprocess-check', node: codeSource.name, found: 'a Code or HTTP node feeds the model on a schedule; the scan can’t tell whether it returns items already processed', fix: 'Check that each run passes only new items.' });
      if (listSource && !hasDedupe)
        hotspots.push({ rule: 'reprocess', node: r.name, effect: 'medium',
          found: `scheduled source with no check for items already processed`,
          fix: 'Pass only new items to the model: Remove Duplicates (“from previous executions”) or a stored last-run marker.' });
    }
    // 6. No filter before AI (lower confidence: only flagged when a list source feeds the model directly)
    if (listSource && !hasFilter && !hasDedupe && !SCHEDULE.includes(trig.type))
      notes.push({ rule: 'no-filter', node: r.name, found: 'every item from the source reaches the model', fix: 'Add a filter so items that need no model skip it.' });
  }
  // One hotspot per rule per node
  const seen = new Set<string>();
  const uniq = hotspots.filter(h => { const k = h.rule + '|' + h.node; if (seen.has(k)) return false; seen.add(k); return true; });
  const rootInfo = roots.map(r => {
    const models = sub(r, 'ai_languageModel'), tools = sub(r, 'ai_tool'), mems = sub(r, 'ai_memory');
    const anc = ancestors(g, r.name), trig = anc.find(n => triggers.includes(n));
    const prompt = text(r.parameters?.text) + '\n' + text(r.parameters?.options?.systemMessage) + '\n' + text(r.parameters?.messages);
    return { name: r.name, type: short(r.type),
      model: models.length ? (modelName(models[0]) || modelName(r)) : (modelName(r) || (/"model"\s*:\s*"([^"]+)"/.exec(String(r.parameters?.jsonBody || '')) || [])[1] || ''),
      prompt: prompt.replace(/\{\{[^}]*\}\}/g, ''), tools: tools.length,
      toolTokens: Math.round(tools.reduce((a, t) => a + (t.parameters?.description || t.parameters?.toolDescription || '').length, 0) / 4) + tools.length * 30,
      window: mems.length ? (mems[0].parameters?.contextWindowLength ?? 5) : 0,
      labelTask: ['textClassifier', 'sentimentAnalysis', 'informationExtractor'].includes(short(r.type)) || LABEL_PROMPT.test(prompt) || (CLASSIFY_SHORT.test(prompt) && prompt.length < 600),
      runsPerMonth: trig && SCHEDULE.includes(trig.type) ? runsPerMonth(trig) : null,
      subNodes: [...models, ...tools, ...mems].map(n => n.name) };
  });
  // An Execute Workflow node with no AI root here: the AI may live in the sub-workflow.
  if (roots.length === 0)
    for (const n of wf.nodes.filter(x => x.type === 'n8n-nodes-base.executeWorkflow' && !x.disabled))
      notes.push({ rule: 'sub-workflow', node: n.name, found: 'AI may run in a sub-workflow', fix: 'Scan that workflow file too.' });
  return { aiRootNodes: roots.length, sizePoints: points, size, roots: rootInfo, hotspots: uniq, notes };
}
