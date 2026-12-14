// Versioned class-A features of a workflow and its prompts (data catalogue, sections A, B and C).
// Pure TypeScript, no Node APIs: the browser computes them before a scan is sent and the API
// checks them on receipt (`classAFactsSchema`) and re-extracts from saved workflows.
//
// Privacy: the output holds numbers, booleans, allowlisted enums and two unpeppered hashes. No
// node name, workflow name, prompt text, URL, credential name or id is copied into it; every
// string is either a member of a closed list below (enums, known versions, the generated node-type list)
// or matches a fixed pattern (country code, hash). `classAFactsSchema`
// enforces that, so a bug here fails closed.
import type { PublicSettings } from '../settings';
import { estimateCosts } from './estimate';
import { canonical, sanitizeWorkflow } from './parse';
import { N8N_NODE_TYPES } from './n8n-node-types';
import { PRICES, PRICES_VERSIONS, priceOf } from './prices';
import {
  FILTERS, LC, LLM_HOST, SCANNER_VERSIONS, graph, isHttpLlm, isRoot, modelName, runsPerMonth, short,
  type N8nNode, type N8nWorkflow, type NoteRuleId, type RuleId, type ScanResult,
} from './scan';
import { sha256Hex } from './sha256';

export const FEATURES_V = 1;

// ---------------------------------------------------------------------------------------------
// Enums (the allowlists). Everything a string field may hold is listed here or matches a pattern.
// ---------------------------------------------------------------------------------------------
export const SIZES = ['S', 'M', 'L', 'custom', 'none'] as const;
export const TRIGGER_KINDS = ['webhook', 'schedule', 'poll', 'chat', 'form', 'manual', 'other', 'none'] as const;
export const AI_KINDS = ['agent', 'chain', 'llm', 'embeddings', 'vector_store', 'classifier', 'other'] as const;
export const PROVIDERS = ['openai', 'anthropic', 'google', 'mistral', 'ollama', 'other', 'none'] as const;
export const MODELS = [...Object.keys(PRICES), 'other', 'none'] as const;
export const RESPONSE_FORMATS = ['text', 'json'] as const;
export const TOOL_KINDS = ['code', 'http', 'workflow', 'vector_store', 'calculator', 'mcp', 'search', 'integration', 'other'] as const;
export const MEMORY_KINDS = ['none', 'buffer_window', 'postgres', 'redis', 'mongodb', 'motorhead', 'zep', 'xata', 'other'] as const;
export const VECTOR_KINDS = ['pinecone', 'qdrant', 'supabase', 'pgvector', 'chroma', 'weaviate', 'milvus', 'mongodb', 'redis', 'memory', 'other'] as const;
export const VECTOR_MODES = ['insert', 'retrieve', 'retrieve_as_tool', 'load', 'update', 'other'] as const;
export const EMBEDDING_MODELS = ['text-embedding-3-small', 'text-embedding-3-large', 'text-embedding-ada-002', 'embed-english-v3.0',
  'embed-multilingual-v3.0', 'text-embedding-004', 'nomic-embed-text', 'other', 'none'] as const;
export const HOST_CATEGORIES = ['openai', 'anthropic', 'google', 'mistral', 'openrouter', 'azure', 'groq', 'deepseek', 'other'] as const;
export const LANGUAGES = ['en', 'es', 'de', 'fr', 'pt', 'it', 'uk', 'ru', 'other'] as const;
export const RULES = ['large-model', 'tool-push', 'many-tools', 'long-memory', 'fast-schedule', 'reprocess'] as const satisfies readonly RuleId[];
export const NOTE_RULES = ['reprocess-check', 'no-filter', 'sub-workflow'] as const satisfies readonly NoteRuleId[];
export const EFFECTS = ['high', 'medium'] as const;
export const RUNS_SOURCES = ['entered', 'schedule', 'none'] as const;
export const CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
export const PAGES = ['home', 'portal'] as const;
export const SOURCES = ['anonymous', 'upload', 'n8n'] as const;

/** The closed list of first-party node types (generated, see scripts/refresh-node-types.mjs). */
export const NODE_TYPE_SET: ReadonlySet<string> = new Set(N8N_NODE_TYPES);
export const COMMUNITY = 'community';
/** Where a first-party-looking type that is not in the list, or any other type, is counted. */
export const NODE_TYPE_BUCKETS = ['base_other', 'langchain_other', COMMUNITY] as const;
const HEX64 = /^[0-9a-f]{64}$/;
const COUNTRY = /^[A-Z]{2}$/;

/** Per-field caps (Ruling AH2): extraction clamps to them, the validator rejects anything above. */
export const CAPS = {
  temperature: 2, maxTokens: 1e7, topK: 1e4, memoryWindow: 1e4, maxIterations: 1e4, maxTries: 1e4, waitBetweenTries: 600_000,
  chunk: 1e7, promptChars: 1e7, runsPerMonth: 1e9, intervalMinutes: 525_600, count: 1e9, money: 1e10, typeVersion: 1e4,
} as const;

export const LIMITS = { aiNodes: 200, agents: 200, rag: 200, prompts: 200, hotspots: 200, nodeTypes: 2000 } as const;

type Enum<T extends readonly string[]> = T[number];
export type Size = Enum<typeof SIZES>;
export type TriggerKind = Enum<typeof TRIGGER_KINDS>;
export type AiKind = Enum<typeof AI_KINDS>;
export type Language = Enum<typeof LANGUAGES>;

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------
export interface PromptFeatures {
  chars: number; estTokens: number;
  /** Share of the characters outside `{{ }}` expressions, 0 to 1 (prompt-caching potential). */
  staticShare: number;
  variables: number; wholeItem: boolean;
  sections: number; bullets: number;
  hasRole: boolean; hasTask: boolean; constraints: number; examples: number;
  hasOutputFormat: boolean; hasJsonSchema: boolean; hasReasoning: boolean;
  language: Language;
}
export interface PromptNodeFacts extends PromptFeatures {
  nodeKind: AiKind;
  /** Position of this prompt's node in `aiNodes`. */
  aiNodeIndex: number;
  /** System part as a share of all prompt characters, 0 to 1. */
  systemShare: number;
  /** How many other AI nodes of this workflow carry the same prompt. */
  duplicates: number;
}
export interface AiNodeFacts {
  kind: AiKind; provider: Enum<typeof PROVIDERS>; model: string;
  temperature: number | null; maxTokens: number | null;
  responseFormat: Enum<typeof RESPONSE_FORMATS>; outputParser: boolean;
  retryOnFail: boolean; maxTries: number | null; waitBetweenTries: number | null;
}
export interface AgentFacts {
  toolCount: number; toolKinds: Partial<Record<Enum<typeof TOOL_KINDS>, number>>;
  toolDescriptionChars: number; toolDescriptionMax: number;
  memoryKind: Enum<typeof MEMORY_KINDS>; memoryWindow: number | null; maxIterations: number | null;
}
export interface RagFacts {
  kind: Enum<typeof VECTOR_KINDS>; mode: Enum<typeof VECTOR_MODES>; embeddingsModel: Enum<typeof EMBEDDING_MODELS>;
  topK: number | null; chunkSize: number | null; chunkOverlap: number | null;
}
export interface HotspotFacts {
  rule: Enum<typeof RULES>; effect: Enum<typeof EFFECTS>;
  /** many-tools: tool count; long-memory: window; fast-schedule: runs per month; else null. */
  value: number | null;
  /** large-model: the model from the price list (or other); else none. */
  model: string;
}
export interface ClassAFacts {
  featuresV: number; scannerV: string; pricesV: string;
  workflow: {
    nodeCount: number; aiNodeCount: number; aiRootCount: number; size: Size;
    depth: number; branchCount: number; mergeCount: number; loopCount: number; subWorkflowCalls: number;
    errorWorkflowSet: boolean; disabledCount: number;
    typeVersions: { min: number; max: number; distinct: number };
    trigger: { kind: TriggerKind; count: number; intervalMinutes: number | null; pollMinutes: number | null };
    nodeTypes: Record<string, number>;
    levers: { cache: boolean; batching: boolean; dedupe: boolean; routing: boolean; filterBeforeAi: boolean; codeNodes: number };
  };
  aiNodes: AiNodeFacts[];
  agents: AgentFacts[];
  rag: RagFacts[];
  directLlm: Partial<Record<Enum<typeof HOST_CATEGORIES>, number>>;
  prompts: PromptNodeFacts[];
  outcome: {
    hotspots: HotspotFacts[];
    notes: Partial<Record<Enum<typeof NOTE_RULES>, number>>;
    runsPerMonth: number | null; runsSource: Enum<typeof RUNS_SOURCES>;
    nowPerMonth: number | null; afterPerMonth: number | null;
    savings: Array<{ rule: Enum<typeof RULES>; savePerMonth: number }>;
    paybackWeeks: number | null;
    currency: Enum<typeof CURRENCIES> | null; page: Enum<typeof PAGES> | null; source: Enum<typeof SOURCES>; country: string | null;
  };
  /**
   * UNPEPPERED SHA-256 hex, computed in the browser. The API must replace both with
   * HMAC(CODE_PEPPER, hex) (`pepperHash` in worker/lib/pepper.ts) and never store these values.
   */
  hashes: { content: string | null; instance: string | null };
}
export interface FeatureContext {
  pricesV: string; scannerV: string;
  /** The site's list prices (the settings' `prices`), for `paybackWeeks`. */
  sitePrices: PublicSettings['prices'];
  /** Runs per month the visitor entered (portal dollar view); absent for a plain scan. */
  runsPerMonth?: number;
  currency?: Enum<typeof CURRENCIES>; page?: Enum<typeof PAGES>; source?: Enum<typeof SOURCES>;
  /** Set by the API from CF-IPCountry, never by the browser. */
  country?: string | null;
}

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------
const round = (x: number, d = 2) => { const f = 10 ** d; return Math.round(x * f) / f; };
const tok = (n: number) => Math.round(n / 4); // same estimator as scan.ts / estimate.ts
const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');
/** A finite number from a number or a plain numeric string; expressions, negatives, NaN and junk give null. */
function numeric(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v === 'string' && /^\d{1,12}(\.\d{1,6})?$/.test(v.trim())) return Number(v);
  return null;
}
/** Non-negative integer: rounded, clamped to `cap`; null for anything that is not a plain number. */
export function intOrNull(v: unknown, cap: number): number | null {
  const n = numeric(v);
  return n === null ? null : Math.min(Math.round(n), cap);
}
/** Non-negative real, clamped to `cap`; null for anything that is not a plain number. */
function realOrNull(v: unknown, cap: number): number | null {
  const n = numeric(v);
  return n === null ? null : Math.min(n, cap);
}
/** A money amount: finite and non-negative, clamped. */
const money = (v: number): number | null => (Number.isFinite(v) ? Math.min(Math.max(0, v), CAPS.money) : null);
const count = <K extends string>(o: Partial<Record<K, number>>, k: K) => { o[k] = (o[k] ?? 0) + 1; };

// ---------------------------------------------------------------------------------------------
// Section B: prompt structure
// ---------------------------------------------------------------------------------------------
const EXPR = /\{\{[\s\S]*?\}\}/g;
const WHOLE_ITEM = /\{\{\s*(?:\$json|\$input\.item\.json|\$input\.all\(\)|\$items\(\))\s*\}\}|JSON\.stringify\(\s*\$json\s*\)|\$json\.toJsonString\(\)|\$json\.toJSON\(\)/;
const HEADING = /^\s{0,3}#{1,6}\s+\S/gm;
const CAPS_LABEL = /^[A-Z][A-Z \/_-]{2,30}:\s*$/gm;
const XML_OPEN = /<([a-z][a-z_]{1,29})>/gi;
const BULLET = /^\s*(?:[-*•]|\d{1,2}[.)])\s+\S/gm;
const ROLE = /\b(you are|you're|act as|acting as|your role is|eres|act[uú]a como|du bist|tu es|vous [eê]tes|voc[eê] [eé]|sei un)\b/i;
const TASK = /(?:^|\n)\s*#{0,6}\s*task\b|\b(your (task|job|goal|mission)|task\s*[:\-]|answer (?:the|each|every)|(?:you )?(?:must|should|will|need to) (?:classify|summari[sz]e|extract|answer|decide|write|translate|qualify|triage|rate|score)|classify|summari[sz]e|extract|qualify|triage|translate)\b/i;
const CONSTRAINT = /\b(do not|don't|never|must not|must|should not|shouldn't|avoid|at most|no more than)\b/gi;
const EXAMPLE_LABEL = /(?:^|\n)\s*(?:#+\s*)?(?:example|ex\.)\s*\d*\s*[:\n]/gi;
const EXAMPLE_TAG = /<example\b/gi;
const EXAMPLE_PAIR = /\b(?:input|user)\s*:[\s\S]{0,400}?\b(?:output|assistant)\s*:/gi;
const OUTPUT_FORMAT = /\b(output format|response format|reply (?:only )?(?:with|in)|respond (?:only )?(?:with|in)|answer (?:only )?(?:with|in)|return (?:only )?(?:a |the |valid )?(?:json|list|table|one)|format\s*[:\-]|write exactly|in (?:json|markdown|yaml|xml) format|json only)\b/i;
const JSON_SCHEMA = /json schema|\$schema|"type"\s*:\s*"(?:object|string|array|number)"|\{\s*"[A-Za-z_][\w]*"\s*:/i;
const REASONING = /\b(step[- ]by[- ]step|think (?:carefully|through|first|before)|chain[- ]of[- ]thought|reason (?:through|step)|explain your (?:reasoning|thinking)|explanation of your (?:reasoning|thinking)|show your (?:work|reasoning))\b/i;

const STOP: Record<Exclude<Language, 'other'>, string[]> = {
  en: ['the', 'and', 'is', 'are', 'of', 'to', 'that', 'for', 'with', 'you', 'your', 'this', 'not', 'be', 'as', 'it', 'or', 'if'],
  es: ['el', 'los', 'las', 'que', 'una', 'por', 'con', 'para', 'como', 'pero', 'más', 'esta', 'este', 'también', 'cuando', 'sobre', 'del'],
  de: ['der', 'die', 'das', 'und', 'ist', 'nicht', 'mit', 'sich', 'auf', 'für', 'ein', 'eine', 'dem', 'des', 'auch', 'wird', 'sind'],
  fr: ['les', 'des', 'est', 'une', 'pour', 'dans', 'qui', 'pas', 'sur', 'vous', 'avec', 'nous', 'sont', 'cette', 'être', 'aussi'],
  pt: ['os', 'não', 'uma', 'para', 'com', 'você', 'mais', 'como', 'dos', 'das', 'são', 'está', 'também', 'quando'],
  it: ['gli', 'che', 'per', 'con', 'non', 'sono', 'della', 'del', 'una', 'più', 'come', 'anche', 'questo', 'quando'],
  uk: ['що', 'та', 'це', 'як', 'для', 'від', 'або', 'які', 'буде', 'має', 'не', 'на'],
  ru: ['что', 'это', 'как', 'для', 'или', 'быть', 'при', 'если', 'который', 'нужно', 'не', 'на'],
};
const STOP_SETS = Object.fromEntries(Object.entries(STOP).map(([k, v]) => [k, new Set(v)])) as Record<string, Set<string>>;

/** A tiny stop-word guess; `other` when nothing wins clearly. */
export function guessLanguage(text: string): Language {
  const words = text.replace(EXPR, ' ').toLowerCase().match(/[\p{L}']+/gu) ?? [];
  if (words.length < 3) return 'other';
  const letters = text.replace(/[^\p{L}]/gu, '');
  const cyr = (letters.match(/[Ѐ-ӿ]/g) ?? []).length;
  const cyrillic = letters.length > 0 && cyr / letters.length >= 0.3;
  const langs = Object.keys(STOP_SETS).filter((l) => (l === 'uk' || l === 'ru') === cyrillic);
  if (cyrillic) {
    if (/[іїєґ]/i.test(text)) return 'uk';
    if (/[ыэъё]/i.test(text)) return 'ru';
  }
  const hits = langs.map((l) => [l, words.reduce((a, w) => a + (STOP_SETS[l].has(w) ? 1 : 0), 0)] as const).sort((a, b) => b[1] - a[1]);
  const [best, second] = [hits[0], hits[1]];
  if (!best || best[1] < 3 || (second && best[1] < second[1] * 1.3)) return 'other';
  return best[0] as Language;
}

const matches = (re: RegExp, s: string) => (s.match(re) ?? []).length;

/** Structure of one prompt: counts, shares and flags, never the text itself. */
export function promptFeatures(text: string): PromptFeatures {
  const t = text.startsWith('=') ? text.slice(1) : text; // n8n marks an expression field with a leading =
  const chars = Math.min(t.length, CAPS.promptChars);
  // `chars` is capped, the expression text is not: clamp so a long prompt cannot give a negative share (the validator would reject it).
  const exprChars = Math.max(0, Math.min(chars, (t.match(EXPR) ?? []).reduce((a, m) => a + m.length, 0)));
  const tags = new Set<string>();
  for (const m of t.matchAll(XML_OPEN)) if (new RegExp(`</${m[1]}>`, 'i').test(t)) tags.add(m[1].toLowerCase());
  return {
    chars,
    estTokens: Math.min(tok(t.length), CAPS.promptChars),
    staticShare: chars === 0 ? 0 : Math.max(0, round((chars - exprChars) / chars, 3)),
    variables: matches(EXPR, t),
    wholeItem: WHOLE_ITEM.test(t),
    sections: matches(HEADING, t) + matches(CAPS_LABEL, t) + tags.size,
    bullets: matches(BULLET, t),
    hasRole: ROLE.test(t),
    hasTask: TASK.test(t),
    constraints: matches(CONSTRAINT, t),
    examples: Math.max(matches(EXAMPLE_LABEL, t) + matches(EXAMPLE_TAG, t), matches(EXAMPLE_PAIR, t)),
    hasOutputFormat: OUTPUT_FORMAT.test(t),
    hasJsonSchema: JSON_SCHEMA.test(t),
    hasReasoning: REASONING.test(t),
    language: guessLanguage(t),
  };
}

// ---------------------------------------------------------------------------------------------
// Section A: workflow structure
// ---------------------------------------------------------------------------------------------
const EMBEDDING_ALLOW = new Set<string>(EMBEDDING_MODELS);

function nodeTypeKey(type: string): string {
  if (NODE_TYPE_SET.has(type)) return type;
  if (type.startsWith('n8n-nodes-base.')) return 'base_other';
  if (type.startsWith('@n8n/')) return 'langchain_other';
  return COMMUNITY;
}

function triggerKind(n: N8nNode): TriggerKind | null {
  const t = n.type, s = t.startsWith(LC) ? t.slice(LC.length) : t;
  if (t === 'n8n-nodes-base.webhook') return 'webhook';
  if (t === 'n8n-nodes-base.formTrigger') return 'form';
  if (s === 'chatTrigger' || s === 'manualChatTrigger') return 'chat';
  if (/^n8n-nodes-base\.(scheduleTrigger|cron|interval)$/.test(t)) return 'schedule';
  if (t === 'n8n-nodes-base.manualTrigger' || t === 'n8n-nodes-base.start') return 'manual';
  if (isObj(n.parameters) && 'pollTimes' in n.parameters) return 'poll';
  if (/^n8n-nodes-base\.(rssFeedReadTrigger|emailReadImap|gmailTrigger|googleSheetsTrigger)$/.test(t)) return 'poll';
  if (/trigger$/i.test(t)) return 'other';
  return null;
}
function pollMinutes(n: N8nNode): number | null {
  const items = n.parameters?.pollTimes?.item;
  const it = Array.isArray(items) ? items[0] : null;
  if (!isObj(it)) return null;
  switch (it.mode) {
    case 'everyMinute': return 1;
    case 'everyHour': return 60;
    case 'everyDay': return 1440;
    case 'everyWeek': return 10080;
    case 'everyMonth': return 43200;
    case 'everyX': {
      const v = numeric(it.value);
      const unit = ({ minutes: 1, hours: 60 } as Record<string, number>)[str(it.unit)];
      return v && unit ? intOrNull(v * unit, CAPS.intervalMinutes) : null;
    }
    default: return null;
  }
}

function aiKindOf(n: N8nNode): AiKind {
  if (isHttpLlm(n)) return 'llm';
  if (n.type.startsWith(LC)) {
    const s = short(n.type);
    if (s === 'agent' || s === 'agentTool') return 'agent';
    if (['chainLlm', 'chainSummarization', 'chainRetrievalQa'].includes(s)) return 'chain';
    if (['textClassifier', 'sentimentAnalysis', 'informationExtractor'].includes(s)) return 'classifier';
    if (['openAi', 'anthropic', 'googleGemini', 'mistralAi', 'ollama', 'perplexity'].includes(s) || /^lm[A-Z]/.test(s)) return 'llm';
    if (s.startsWith('embeddings')) return 'embeddings';
    if (s.startsWith('vectorStore')) return 'vector_store';
    return 'other';
  }
  return 'llm'; // n8n-nodes-base.openAi and the other direct model nodes
}
const isAiNode = (n: N8nNode) => isRoot(n) || (n.type.startsWith(LC) && /^(lm[A-Z]|embeddings|vectorStore)/.test(short(n.type)));

function providerOfType(n: N8nNode): Enum<typeof PROVIDERS> | undefined {
  const t = (isHttpLlm(n) ? String(n.parameters?.url ?? '') : n.type).toLowerCase();
  if (/openai|azure/.test(t)) return 'openai';
  if (/anthropic/.test(t)) return 'anthropic';
  if (/gemini|google|vertex/.test(t)) return 'google';
  if (/mistral/.test(t)) return 'mistral';
  if (/ollama/.test(t)) return 'ollama';
  return undefined;
}
function hostCategory(url: string): Enum<typeof HOST_CATEGORIES> {
  const u = url.toLowerCase();
  if (/openai\.azure\.com/.test(u)) return 'azure';
  if (/api\.openai\.com/.test(u)) return 'openai';
  if (/api\.anthropic\.com/.test(u)) return 'anthropic';
  if (/generativelanguage\.googleapis\.com/.test(u)) return 'google';
  if (/api\.mistral\.ai/.test(u)) return 'mistral';
  if (/openrouter\.ai/.test(u)) return 'openrouter';
  if (/api\.groq\.com/.test(u)) return 'groq';
  if (/api\.deepseek\.com/.test(u)) return 'deepseek';
  return 'other';
}
const MODEL_PAIR = /"model"\s*:\s*"([^"]+)"/;
/** Model id as an enum: a price-list key, `other` for an unlisted model, `none` when there is no model. */
function modelEnum(raw: string): { model: string; provider?: Enum<typeof PROVIDERS> } {
  if (!raw) return { model: 'none' };
  const p = priceOf(raw);
  return p ? { model: p.key, provider: p.provider } : { model: 'other' };
}

function toolKind(n: N8nNode): Enum<typeof TOOL_KINDS> {
  if (!n.type.startsWith(LC)) return /tool$/i.test(n.type) ? 'integration' : 'other';
  const s = short(n.type);
  if (s === 'toolCode') return 'code';
  if (s === 'toolHttpRequest') return 'http';
  if (s === 'toolWorkflow') return 'workflow';
  if (s === 'toolVectorStore' || /^vectorStore.*Tool$/.test(s)) return 'vector_store';
  if (s === 'toolCalculator') return 'calculator';
  if (/mcp/i.test(s)) return 'mcp';
  if (/^tool(Wikipedia|SerpApi|Searxng|WolframAlpha)$/.test(s)) return 'search';
  if (/Tool$/.test(s)) return 'integration';
  return 'other';
}
function memoryKind(n: N8nNode): Enum<typeof MEMORY_KINDS> {
  const s = short(n.type);
  if (s === 'memoryBufferWindow') return 'buffer_window';
  if (s === 'memoryPostgresChat') return 'postgres';
  if (s === 'memoryRedisChat') return 'redis';
  if (s === 'memoryMongoDbChat') return 'mongodb';
  if (s === 'memoryMotorhead') return 'motorhead';
  if (s === 'memoryZep') return 'zep';
  if (s === 'memoryXata') return 'xata';
  return 'other';
}
function vectorKind(n: N8nNode): Enum<typeof VECTOR_KINDS> {
  const s = short(n.type).replace(/^vectorStore/, '').replace(/Tool$/, '').toLowerCase();
  for (const k of VECTOR_KINDS) if (k !== 'other' && k !== 'memory' && s.includes(k === 'chroma' ? 'chroma' : k)) return k;
  if (s.includes('inmemory') || s.includes('memory')) return 'memory';
  return 'other';
}
function vectorMode(n: N8nNode): Enum<typeof VECTOR_MODES> {
  const m = str(n.parameters?.mode);
  if (m === 'insert') return 'insert';
  if (m === 'retrieve') return 'retrieve';
  if (m === 'retrieve-as-tool') return 'retrieve_as_tool';
  if (m === 'load') return 'load';
  if (m === 'update') return 'update';
  return 'other';
}
function embeddingModel(n: N8nNode | undefined): Enum<typeof EMBEDDING_MODELS> {
  if (!n) return 'none';
  const raw = n.parameters?.model ?? n.parameters?.modelName;
  const v = (typeof raw === 'string' ? raw : isObj(raw) ? str(raw.value) : '').toLowerCase().replace(/^.*\//, '');
  if (!v) return 'none';
  return EMBEDDING_ALLOW.has(v) ? (v as Enum<typeof EMBEDDING_MODELS>) : 'other';
}

function longestPath(names: string[], main: Record<string, string[]>, hasParent: Set<string>): number {
  const memo = new Map<string, number>(), stack = new Set<string>();
  const dfs = (n: string): number => {
    const known = memo.get(n);
    if (known !== undefined) return known;
    if (stack.has(n)) return 0; // a loop: do not follow the back edge
    stack.add(n);
    let best = 0;
    for (const d of new Set(main[n] ?? [])) best = Math.max(best, dfs(d));
    stack.delete(n);
    memo.set(n, best + 1);
    return best + 1;
  };
  let depth = 0;
  try {
    for (const n of names) if (!hasParent.has(n)) depth = Math.max(depth, dfs(n));
  } catch { return names.length; } // pathological chain deeper than the call stack
  return depth;
}

/** Memory window: n8n's default of 5 when unset, else the number if it is one (an expression gives null). */
function windowOf(mem: N8nNode): number | null {
  const w = mem.parameters?.contextWindowLength;
  return w === undefined ? 5 : intOrNull(w, CAPS.memoryWindow);
}

function promptParts(n: N8nNode): { sys: string; user: string } {
  const p = n.parameters ?? {};
  const strip = (s: string) => (s.startsWith('=') ? s.slice(1) : s);
  const sys: string[] = [], user: string[] = [];
  for (const s of [p.options?.systemMessage, p.options?.systemPromptTemplate, p.systemMessage]) if (typeof s === 'string' && s) sys.push(strip(s));
  for (const s of [p.text, p.inputText, p.prompt]) if (typeof s === 'string' && s) user.push(strip(s));
  const mv = p.messages?.messageValues;
  if (Array.isArray(mv)) for (const m of mv) {
    if (!isObj(m) || typeof m.message !== 'string' || !m.message) continue;
    (/^(Human|AI)/.test(str(m.type)) ? user : sys).push(strip(m.message));
  }
  const vals = p.messages?.values;
  if (Array.isArray(vals)) for (const m of vals) if (isObj(m) && typeof m.content === 'string' && m.content) (m.role === 'system' ? sys : user).push(strip(m.content));
  return { sys: sys.join('\n'), user: user.join('\n') };
}

const jsonFormat = (n: N8nNode): boolean => {
  const o = n.parameters?.options ?? {};
  const rf = o.responseFormat ?? n.parameters?.responseFormat;
  const rfType = typeof rf === 'string' ? rf : isObj(rf) ? str(rf.type) : '';
  return /json/i.test(rfType) || o.format === 'json' || n.parameters?.jsonOutput === true || /json/i.test(str(o.responseMimeType));
};

/** Class-A facts for one workflow (catalogue sections A, B, C). `wf` may be the raw export or its sanitized copy. */
export function extractFeatures(wf: N8nWorkflow, scan: ScanResult, ctx: FeatureContext): ClassAFacts {
  const clean = sanitizeWorkflow(wf);
  const nodes = clean.nodes;
  const g = graph(clean);
  const enabled = nodes.filter((n) => !n.disabled);
  const sub = (n: N8nNode, t: string) => (g.into[n.name]?.[t] || []).map((x) => g.byName[x]);

  // Node mix and version spread
  const mix: Record<string, number> = {};
  for (const n of nodes) { const k = nodeTypeKey(n.type); mix[k] = (mix[k] ?? 0) + 1; }
  const nodeTypes = Object.fromEntries(Object.keys(mix).sort().map((k) => [k, mix[k]])); // closed list: at most ~600 keys
  const versions = nodes.map((n) => n.typeVersion).filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0)
    .map((v) => Math.min(v, CAPS.typeVersion));

  // Graph
  const hasParent = new Set(Object.keys(g.parents));
  const mainOut = Object.values(g.main).map((d) => new Set(d).size);
  const mainIn = Object.values(g.parents).map((p) => new Set(p).size);

  // Trigger: the first enabled non-manual trigger, else a manual one
  const triggers = enabled.map((n) => ({ n, k: triggerKind(n) })).filter((x): x is { n: N8nNode; k: TriggerKind } => x.k !== null);
  const chosen = triggers.find((t) => t.k !== 'manual') ?? triggers[0];
  const runs = chosen?.k === 'schedule' ? runsPerMonth(chosen.n) : 0;

  // Levers
  const roots = enabled.filter(isRoot);
  const ancestorTypes = (name: string): Set<string> => {
    const seen = new Set<string>(), q = [...(g.parents[name] ?? [])];
    while (q.length) { const x = q.shift()!; if (seen.has(x)) continue; seen.add(x); q.push(...(g.parents[x] ?? [])); }
    return new Set([...seen].map((x) => g.byName[x].type));
  };
  const ancestorSets = roots.map((r) => ancestorTypes(r.name));
  const code = (n: N8nNode) => str(n.parameters?.jsCode);
  const levers = {
    cache: nodes.some((n) => /^n8n-nodes-base\.(redis|memcached)$/.test(n.type) || (n.type === 'n8n-nodes-base.code' && /\bcache\b/i.test(code(n)))),
    batching: nodes.some((n) => n.type === 'n8n-nodes-base.splitInBatches' || n.type === 'n8n-nodes-base.aggregate' || isObj(n.parameters?.options?.batching)),
    dedupe: nodes.some((n) => n.type === 'n8n-nodes-base.removeDuplicates' || n.type === 'n8n-nodes-base.compareDatasets' ||
      (n.type === 'n8n-nodes-base.code' && /getWorkflowStaticData|lastRun|updated_after|created_after/i.test(code(n)))),
    routing: ancestorSets.some((s) => s.has('n8n-nodes-base.if') || s.has('n8n-nodes-base.switch')),
    filterBeforeAi: ancestorSets.some((s) => FILTERS.some((f) => s.has(f))),
    codeNodes: nodes.filter((n) => /^n8n-nodes-base\.(code|function|functionItem)$/.test(n.type)).length,
  };

  // AI nodes, agents, rag, direct calls
  const rootByName = new Map(scan.roots.map((r) => [r.name, r]));
  const aiNodes: AiNodeFacts[] = [];
  const aiIndex = new Map<string, number>(); // node name -> position in aiNodes (names stay inside this function)
  nodes.forEach((n) => {
    if (n.disabled || !isAiNode(n)) return;
    const o = n.parameters?.options ?? {};
    const kind = aiKindOf(n);
    const rawModel = kind === 'embeddings' || kind === 'vector_store' ? '' : (rootByName.get(n.name)?.model ?? modelName(n) ??
      '') || (MODEL_PAIR.exec(str(n.parameters?.jsonBody))?.[1] ?? '');
    const m = modelEnum(rawModel);
    const provider = m.provider ?? providerOfType(n) ?? (m.model === 'none' ? 'none' : 'other');
    aiIndex.set(n.name, aiNodes.length);
    aiNodes.push({
      kind, provider, model: m.model,
      temperature: realOrNull(o.temperature ?? n.parameters?.temperature, CAPS.temperature),
      maxTokens: intOrNull(o.maxTokens ?? o.maxTokensToSample ?? o.maxOutputTokens ?? o.max_tokens, CAPS.maxTokens),
      responseFormat: jsonFormat(n) ? 'json' : 'text',
      outputParser: n.parameters?.hasOutputParser === true || sub(n, 'ai_outputParser').length > 0,
      retryOnFail: n.retryOnFail === true,
      maxTries: n.retryOnFail === true ? intOrNull(n.maxTries, CAPS.maxTries) : null,
      waitBetweenTries: n.retryOnFail === true ? intOrNull(n.waitBetweenTries, CAPS.waitBetweenTries) : null,
    });
  });

  const agents: AgentFacts[] = [];
  const prompts: Array<PromptNodeFacts & { _h: string }> = [];
  for (const r of roots) {
    const kind = aiKindOf(r);
    if (kind === 'agent') {
      const tools = sub(r, 'ai_tool'), mems = sub(r, 'ai_memory');
      const kinds: AgentFacts['toolKinds'] = {};
      for (const t of tools) count(kinds, toolKind(t));
      const lens = tools.map((t) => str(t.parameters?.description || t.parameters?.toolDescription).length);
      agents.push({
        toolCount: tools.length, toolKinds: kinds,
        toolDescriptionChars: lens.reduce((a, b) => a + b, 0), toolDescriptionMax: Math.max(0, ...lens),
        memoryKind: mems.length ? memoryKind(mems[0]) : 'none',
        memoryWindow: mems.length ? windowOf(mems[0]) : null,
        maxIterations: intOrNull(r.parameters?.options?.maxIterations, CAPS.maxIterations),
      });
    }
    if (isHttpLlm(r)) continue; // its body is dropped by the sanitizer: no prompt to look at
    const { sys, user } = promptParts(r);
    if (!sys && !user) continue;
    const combined = [sys, user].filter(Boolean).join('\n');
    const aiNodeIndex = aiIndex.get(r.name);
    if (aiNodeIndex === undefined || aiNodeIndex >= LIMITS.aiNodes) continue;
    prompts.push({
      ...promptFeatures(combined), nodeKind: kind, aiNodeIndex,
      systemShare: round(sys.length / Math.max(1, sys.length + user.length), 3),
      duplicates: 0, _h: sha256Hex(combined),
    });
  }
  const seenHash = new Map<string, number>();
  for (const p of prompts) seenHash.set(p._h, (seenHash.get(p._h) ?? 0) + 1);
  for (const p of prompts) p.duplicates = (seenHash.get(p._h) ?? 1) - 1;

  const rag: RagFacts[] = [];
  for (const vs of enabled.filter((n) => n.type.startsWith(LC) && /^vectorStore/.test(short(n.type)) && !/Tool$/.test(short(n.type)))) {
    const loader = sub(vs, 'ai_document')[0];
    const splitter = loader ? sub(loader, 'ai_textSplitter')[0] : undefined;
    rag.push({
      kind: vectorKind(vs), mode: vectorMode(vs), embeddingsModel: embeddingModel(sub(vs, 'ai_embedding')[0]),
      topK: intOrNull(vs.parameters?.topK ?? vs.parameters?.options?.topK, CAPS.topK),
      chunkSize: splitter ? intOrNull(splitter.parameters?.chunkSize, CAPS.chunk) : null,
      chunkOverlap: splitter ? intOrNull(splitter.parameters?.chunkOverlap, CAPS.chunk) : null,
    });
  }

  const directLlm: ClassAFacts['directLlm'] = {};
  for (const n of enabled) if (isHttpLlm(n) && LLM_HOST.test(String(n.parameters?.url ?? ''))) count(directLlm, hostCategory(String(n.parameters?.url)));

  // Section C: scan outcome
  const hotspots: HotspotFacts[] = scan.hotspots.map((h) => {
    const root = scan.roots.find((r) => r.name === h.node);
    const target = scan.roots.find((r) => r.name === h.target);
    let value: number | null = null;
    if (h.rule === 'many-tools') value = root ? intOrNull(root.tools, CAPS.count) : null;
    else if (h.rule === 'long-memory') value = g.byName[h.node] ? windowOf(g.byName[h.node]) : null;
    else if (h.rule === 'fast-schedule') value = g.byName[h.node] ? intOrNull(runsPerMonth(g.byName[h.node]), CAPS.runsPerMonth) : null;
    return { rule: h.rule, effect: h.effect, value, model: h.rule === 'large-model' ? modelEnum(target?.model ?? '').model : 'none' };
  });
  const notes: ClassAFacts['outcome']['notes'] = {};
  for (const n of scan.notes) count(notes, n.rule);

  let nowPerMonth: number | null = null, afterPerMonth: number | null = null;
  const savings: ClassAFacts['outcome']['savings'] = [];
  try {
    const est = estimateCosts(clean, scan, ctx.runsPerMonth !== undefined ? { runsPerMonth: ctx.runsPerMonth } : {});
    if (est.nodes.some((x) => x.nowPerMonth !== undefined)) { nowPerMonth = money(est.nowPerMonth); afterPerMonth = money(est.afterPerMonth); }
    for (const x of est.nodes) for (const h of x.hotspots ?? []) {
      const save = money(h.savePerMonth);
      if (save !== null) savings.push({ rule: h.rule, savePerMonth: save });
    }
  } catch { /* an estimate that cannot be computed is simply absent */ }
  const size: Size = scan.size ?? 'none';
  const saved = nowPerMonth !== null && afterPerMonth !== null ? nowPerMonth - afterPerMonth : 0;
  const price = size === 'S' || size === 'M' || size === 'L' ? ctx.sitePrices[size].USD : null;
  // Same cut-off as the report (Ruling Z): no payback figure beyond 24 months.
  const weeksRaw = price && saved > 0 ? ((price / saved) * 52) / 12 : null;
  const weeks = weeksRaw !== null && weeksRaw <= 104 ? round(weeksRaw, 1) : null;
  const runsEntered = intOrNull(ctx.runsPerMonth, CAPS.runsPerMonth);
  const scheduleRuns = scan.roots.map((r) => intOrNull(r.runsPerMonth, CAPS.runsPerMonth)).find((v) => v !== null && v > 0) ?? null;

  // Hashes (unpeppered; the API peppers them). Names and ids of the workflow itself are left out.
  const structure = canonical({ nodes: clean.nodes, connections: clean.connections ?? {} });
  const instanceId = isObj(wf.meta) ? wf.meta.instanceId : undefined;

  return {
    featuresV: FEATURES_V, scannerV: ctx.scannerV, pricesV: ctx.pricesV,
    workflow: {
      nodeCount: nodes.length, aiNodeCount: scan.sizePoints, aiRootCount: scan.aiRootNodes, size,
      depth: longestPath(nodes.map((n) => n.name), g.main, hasParent),
      branchCount: mainOut.filter((c) => c >= 2).length,
      mergeCount: mainIn.filter((c) => c >= 2).length,
      loopCount: nodes.filter((n) => /^n8n-nodes-base\.(splitInBatches|loop)/i.test(n.type)).length,
      subWorkflowCalls: nodes.filter((n) => n.type === 'n8n-nodes-base.executeWorkflow' || n.type === `${LC}toolWorkflow`).length,
      errorWorkflowSet: isObj(wf.settings) && typeof wf.settings.errorWorkflow === 'string' && wf.settings.errorWorkflow.length > 0,
      disabledCount: nodes.filter((n) => n.disabled === true).length,
      typeVersions: { min: versions.length ? Math.min(...versions) : 0, max: versions.length ? Math.max(...versions) : 0, distinct: new Set(versions).size },
      trigger: {
        kind: chosen?.k ?? 'none', count: triggers.length,
        intervalMinutes: runs > 0 ? intOrNull(Math.max(1, 43200 / runs), CAPS.intervalMinutes) : null,
        pollMinutes: chosen?.k === 'poll' ? pollMinutes(chosen.n) : null,
      },
      nodeTypes, levers,
    },
    aiNodes: aiNodes.slice(0, LIMITS.aiNodes),
    agents: agents.slice(0, LIMITS.agents),
    rag: rag.slice(0, LIMITS.rag),
    directLlm,
    prompts: prompts.slice(0, LIMITS.prompts).map(({ _h, ...p }) => p),
    outcome: {
      hotspots: hotspots.slice(0, LIMITS.hotspots), notes,
      runsPerMonth: runsEntered ?? scheduleRuns, runsSource: runsEntered !== null ? 'entered' : scheduleRuns !== null ? 'schedule' : 'none',
      nowPerMonth, afterPerMonth, savings: savings.slice(0, LIMITS.hotspots), paybackWeeks: weeks,
      currency: ctx.currency ?? null, page: ctx.page ?? null, source: ctx.source ?? 'anonymous',
      country: typeof ctx.country === 'string' && COUNTRY.test(ctx.country) ? ctx.country : null,
    },
    hashes: {
      content: sha256Hex('content:' + structure),
      instance: typeof instanceId === 'string' && instanceId ? sha256Hex('instance:' + instanceId) : null,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// classAFactsSchema: a hand-written validator for exactly the shape above
// ---------------------------------------------------------------------------------------------
type Check = (v: unknown, path: string) => string | null;
const fail = (path: string, why: string) => `${path}: ${why}`; // never echoes the offending value

const isBool: Check = (v, p) => (typeof v === 'boolean' ? null : fail(p, 'expected a boolean'));
const int = (max = 1e12): Check => (v, p) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= max ? null : fail(p, 'expected a non-negative integer');
const real = (max = 1e12): Check => (v, p) =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? null : fail(p, 'expected a non-negative finite number');
const oneOf = (allowed: readonly string[]): Check => { const s = new Set(allowed); return (v, p) => (typeof v === 'string' && s.has(v) ? null : fail(p, 'value not allowed')); };
const pattern = (re: RegExp): Check => (v, p) => (typeof v === 'string' && re.test(v) ? null : fail(p, 'value not allowed'));
const nullable = (c: Check): Check => (v, p) => (v === null ? null : c(v, p));
const arr = (item: Check, max: number): Check => (v, p) => {
  if (!Array.isArray(v)) return fail(p, 'expected an array');
  if (v.length > max) return fail(p, 'too many entries');
  for (let i = 0; i < v.length; i++) { const e = item(v[i], `${p}[${i}]`); if (e) return e; }
  return null;
};
const rec = (key: Check, value: Check, max: number): Check => (v, p) => {
  if (!isObj(v)) return fail(p, 'expected an object');
  const ks = Object.keys(v);
  if (ks.length > max) return fail(p, 'too many entries');
  for (const k of ks) { const e = key(k, `${p}.<key>`) ?? value(v[k], `${p}.${k.length > 40 ? '<key>' : k}`); if (e) return e; }
  return null;
};
const obj = (shape: Record<string, Check>): Check => (v, p) => {
  if (!isObj(v) || Object.getPrototypeOf(v) !== Object.prototype) return fail(p, 'expected an object');
  for (const k of Object.keys(v)) if (!Object.prototype.hasOwnProperty.call(shape, k)) return fail(p, 'unknown key');
  for (const [k, c] of Object.entries(shape)) {
    if (!Object.prototype.hasOwnProperty.call(v, k)) return fail(`${p}.${k}`, 'missing');
    const e = c(v[k], `${p}.${k}`);
    if (e) return e;
  }
  return null;
};

const share = (): Check => (v, p) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1 ? null : fail(p, 'expected a number from 0 to 1'));
const nodeTypeKeyCheck: Check = (v, p) =>
  typeof v === 'string' && (NODE_TYPE_SET.has(v) || (NODE_TYPE_BUCKETS as readonly string[]).includes(v)) ? null : fail(p, 'key not allowed');
const enumKey = (allowed: readonly string[]): Check => oneOf(allowed);
const nullIntCap = (cap: number) => nullable(int(cap));

const promptShape = {
  chars: int(CAPS.promptChars), estTokens: int(CAPS.promptChars), staticShare: share(), variables: int(), wholeItem: isBool, sections: int(), bullets: int(),
  hasRole: isBool, hasTask: isBool, constraints: int(), examples: int(), hasOutputFormat: isBool, hasJsonSchema: isBool,
  hasReasoning: isBool, language: oneOf(LANGUAGES),
};

const classAShape: Record<string, Check> = {
  featuresV: int(1000), scannerV: oneOf(SCANNER_VERSIONS), pricesV: oneOf(PRICES_VERSIONS),
  workflow: obj({
    nodeCount: int(CAPS.count), aiNodeCount: int(CAPS.count), aiRootCount: int(CAPS.count), size: oneOf(SIZES),
    depth: int(CAPS.count), branchCount: int(CAPS.count), mergeCount: int(CAPS.count), loopCount: int(CAPS.count), subWorkflowCalls: int(CAPS.count),
    errorWorkflowSet: isBool, disabledCount: int(CAPS.count),
    typeVersions: obj({ min: real(CAPS.typeVersion), max: real(CAPS.typeVersion), distinct: int(CAPS.typeVersion) }),
    trigger: obj({ kind: oneOf(TRIGGER_KINDS), count: int(CAPS.count), intervalMinutes: nullIntCap(CAPS.intervalMinutes), pollMinutes: nullIntCap(CAPS.intervalMinutes) }),
    nodeTypes: rec(nodeTypeKeyCheck, int(CAPS.count), LIMITS.nodeTypes),
    levers: obj({ cache: isBool, batching: isBool, dedupe: isBool, routing: isBool, filterBeforeAi: isBool, codeNodes: int(CAPS.count) }),
  }),
  aiNodes: arr(obj({
    kind: oneOf(AI_KINDS), provider: oneOf(PROVIDERS), model: oneOf(MODELS),
    temperature: nullable(real(CAPS.temperature)), maxTokens: nullIntCap(CAPS.maxTokens), responseFormat: oneOf(RESPONSE_FORMATS), outputParser: isBool,
    retryOnFail: isBool, maxTries: nullIntCap(CAPS.maxTries), waitBetweenTries: nullIntCap(CAPS.waitBetweenTries),
  }), LIMITS.aiNodes),
  agents: arr(obj({
    toolCount: int(CAPS.count), toolKinds: rec(enumKey(TOOL_KINDS), int(CAPS.count), TOOL_KINDS.length),
    toolDescriptionChars: int(CAPS.promptChars), toolDescriptionMax: int(CAPS.promptChars),
    memoryKind: oneOf(MEMORY_KINDS), memoryWindow: nullIntCap(CAPS.memoryWindow), maxIterations: nullIntCap(CAPS.maxIterations),
  }), LIMITS.agents),
  rag: arr(obj({
    kind: oneOf(VECTOR_KINDS), mode: oneOf(VECTOR_MODES), embeddingsModel: oneOf(EMBEDDING_MODELS),
    topK: nullIntCap(CAPS.topK), chunkSize: nullIntCap(CAPS.chunk), chunkOverlap: nullIntCap(CAPS.chunk),
  }), LIMITS.rag),
  directLlm: rec(enumKey(HOST_CATEGORIES), int(CAPS.count), HOST_CATEGORIES.length),
  prompts: arr(obj({ ...promptShape, nodeKind: oneOf(AI_KINDS), aiNodeIndex: int(LIMITS.aiNodes), systemShare: share(), duplicates: int(CAPS.count) }), LIMITS.prompts),
  outcome: obj({
    hotspots: arr(obj({ rule: oneOf(RULES), effect: oneOf(EFFECTS), value: nullIntCap(CAPS.runsPerMonth), model: oneOf(MODELS) }), LIMITS.hotspots),
    notes: rec(enumKey(NOTE_RULES), int(CAPS.count), NOTE_RULES.length),
    runsPerMonth: nullIntCap(CAPS.runsPerMonth), runsSource: oneOf(RUNS_SOURCES),
    nowPerMonth: nullable(real(CAPS.money)), afterPerMonth: nullable(real(CAPS.money)),
    savings: arr(obj({ rule: oneOf(RULES), savePerMonth: real(CAPS.money) }), LIMITS.hotspots),
    paybackWeeks: nullable(real(104)),
    currency: nullable(oneOf(CURRENCIES)), page: nullable(oneOf(PAGES)), source: oneOf(SOURCES), country: nullable(pattern(COUNTRY)),
  }),
  hashes: obj({ content: nullable(pattern(HEX64)), instance: nullable(pattern(HEX64)) }),
};
const validateFacts = obj(classAShape);

export type SchemaResult = { success: true; data: ClassAFacts } | { success: false; error: string };
export const classAFactsSchema = {
  /** Checks the exact shape of `extractFeatures`' output; `error` names the path, never the value. */
  safeParse(input: unknown): SchemaResult {
    let error = validateFacts(input, 'facts');
    if (!error) {
      // A prompt row points at its AI node: the index must exist.
      const f = input as ClassAFacts;
      const bad = f.prompts.findIndex((p) => p.aiNodeIndex >= f.aiNodes.length);
      if (bad >= 0) error = fail(`facts.prompts[${bad}].aiNodeIndex`, 'no such AI node');
    }
    return error ? { success: false, error } : { success: true, data: input as ClassAFacts };
  },
  /** Throws on invalid input; returns the same object typed. */
  parse(input: unknown): ClassAFacts {
    const r = this.safeParse(input);
    if (!r.success) throw new Error(r.error);
    return r.data;
  },
};
