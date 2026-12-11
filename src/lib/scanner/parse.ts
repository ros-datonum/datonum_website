// Reads files the visitor drops on the scan. Pure functions, no Node APIs: runs in the browser.
import { LLM_HOST, type N8nWorkflow } from './scan';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export type ParsedFile =
  | { name: string; ok: true; workflows: N8nWorkflow[]; key: string; keys: string[] }
  | { name: string; ok: false; error: 'too-large' | 'not-json' | 'not-workflow' };

const isNode = (n: unknown) =>
  !!n && typeof n === 'object' && typeof (n as any).name === 'string' && typeof (n as any).type === 'string';
const isWorkflow = (v: unknown): v is N8nWorkflow =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as { nodes?: unknown }).nodes) &&
  (v as { nodes: unknown[] }).nodes.every(isNode);

// FNV-1a, 32 bit, as 8 hex characters.
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** JSON with object keys sorted, so the same content always gives the same text. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  if (v && typeof v === 'object')
    return '{' + Object.keys(v as object).sort().map((k) => JSON.stringify(k) + ':' + canonical((v as Record<string, unknown>)[k])).join(',') + '}';
  return JSON.stringify(v ?? null);
}

/**
 * Duplicate key of one workflow: a hash of the sanitized content (nodes as name, type and
 * parameters, in name order, plus connections), prefixed with the n8n `id` when there is one
 * (`id:hash`). Two exports that differ only in a secret or a webhook path get the same key; two
 * different workflows with the same nodes do not. An edited re-export keeps its id but gets a new
 * hash, so the scan can replace the earlier result instead of calling it a duplicate.
 */
export function workflowKey(wf: N8nWorkflow): string {
  const clean = sanitizeWorkflow(wf);
  const nodes = clean.nodes
    .map((n) => ({ name: n.name, type: n.type, parameters: n.parameters ?? {} }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const hash = fnv1a(canonical({ nodes, connections: clean.connections ?? {} }));
  return typeof wf.id === 'string' && wf.id ? `${wf.id}:${hash}` : 'h' + hash;
}

/** The n8n id part of a workflow key, or null for a key without an id. */
export function keyId(key: string): string | null {
  const i = key.lastIndexOf(':');
  return i > 0 ? key.slice(0, i) : null;
}

/** The content-hash part of a workflow key: the same for one workflow with and without an n8n id. */
export function keyHash(key: string): string {
  const i = key.lastIndexOf(':');
  return i > 0 ? key.slice(i + 1) : key.slice(1);
}

export function parseWorkflowFiles(files: { name: string; text: string; bytes: number }[]): ParsedFile[] {
  return files.map((f): ParsedFile => {
    if (f.bytes > MAX_FILE_BYTES) return { name: f.name, ok: false, error: 'too-large' };
    let data: unknown;
    try { data = JSON.parse(f.text); } catch { return { name: f.name, ok: false, error: 'not-json' }; }
    const workflows = (Array.isArray(data) ? data : [data]).filter(isWorkflow);
    // A credentials export is an array of { type, data } objects with no nodes: nothing usable.
    if (workflows.length === 0) return { name: f.name, ok: false, error: 'not-workflow' };
    // File-level key: a single workflow keeps its own key; several are joined in sorted order.
    const keys = workflows.map(workflowKey);
    const key = keys.length === 1 ? keys[0] : [...keys].sort().join('+');
    return { name: f.name, ok: true, workflows, key, keys };
  });
}

const SECRET_NAME = /key|token|secret|password|authorization/i;
const MAX_TOKENS = /^max_?(output_?)?tokens(ToSample)?$/i;
// Parameters whose values are credentials or request data the scanner never reads.
const DROP_PARAMS = new Set(['jsonHeaders', 'jsonQuery', 'queryString']);
// n8n lists of { name, value }: keep the names, drop the values.
const PAIR_LISTS = new Set(['queryParameters', 'headerParameters', 'bodyParameters']);
const MODEL_PAIR = /"model"\s*:\s*"([^"]+)"/;

const URL_TOKEN = /https?:\/\/[^\s"'`<>)\]}]+/gi;

/** A URL reduced to scheme and host: no userinfo, port-less path, query or fragment. */
function originOf(token: string): string {
  try {
    return new URL(token).origin;
  } catch {
    // Not parseable (an n8n expression inside, or odd userinfo): cut the authority by hand.
    const scheme = /^https?:\/\//i.exec(token)![0];
    const rest = token.slice(scheme.length);
    const beforeQuery = rest.split(/[?#]/, 1)[0];
    const at = beforeQuery.lastIndexOf('@');
    const authority = (at >= 0 ? beforeQuery.slice(at + 1) : beforeQuery).split('/', 1)[0];
    return scheme + authority;
  }
}

/** Removes secret-looking content from a free-text string. */
export function redactString(s: string, keepLongRuns = false): string {
  let out = s
    .replace(URL_TOKEN, originOf)
    .replace(/\bBearer\s+[^\s"',;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bxox[a-z]-[\w-]+/gi, '[redacted]')
    .replace(/\bgh[pousr]_\w{8,}/g, '[redacted]')
    .replace(/\bAIza[\w-]{20,}/g, '[redacted]')
    .replace(/\b(api[_-]?key|key|token|secret|password|authorization)(["']?\s*[:=]\s*)["']?[^\s"',;&}]+["']?/gi, '$1$2[redacted]');
  if (!keepLongRuns) out = out.replace(/[A-Za-z0-9+/_-]{32,}={0,2}/g, '[redacted]');
  return out;
}

// The scanner recognises HTTP Request nodes that call a model API by host, so such a URL
// is reduced to its public origin. Any other URL is dropped.
function publicOrigin(v: string): string | undefined {
  const m = /https?:\/\/[^\s"'`<>)\]}]+/i.exec(v);
  if (!m) return undefined;
  const origin = originOf(m[0]);
  return LLM_HOST.test(origin) ? origin : undefined;
}

// A session key can be a secret, but the scanner needs to know whether it is fixed or an expression.
const reduceSessionKey = (v: unknown) => (typeof v === 'string' ? (v.trim().startsWith('=') ? '=' : 'fixed') : undefined);

// Model names (also inside a resource locator) can be long, e.g. 'anthropic/claude-3-5-sonnet-20241022': keep them whole.
function cleanModel(v: unknown): unknown {
  if (typeof v === 'string') return redactString(v, true);
  if (v && typeof v === 'object' && !Array.isArray(v))
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) =>
      [k, k === 'value' || k === 'cachedResultName' ? cleanModel(x) : clean(x)]).filter(([, x]) => x !== undefined));
  return clean(v);
}

function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean).filter(x => x !== undefined);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // n8n header and query parameter entries are { name: 'Authorization', value: '...' }.
    const secretEntry = typeof o.name === 'string' && SECRET_NAME.test(o.name);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) {
      if (k === 'sessionKey') { const r = reduceSessionKey(x); if (r !== undefined) out[k] = r; continue; }
      // Token limits (maxTokens, maxTokensToSample) match the secret pattern but are plain numbers: keep those.
      if (MAX_TOKENS.test(k) && typeof x === 'number' && Number.isFinite(x)) { out[k] = x; continue; }
      if (SECRET_NAME.test(k) || DROP_PARAMS.has(k)) continue;
      if (PAIR_LISTS.has(k)) {
        const list = (x as any)?.parameters;
        if (Array.isArray(list)) out[k] = { parameters: list.map(p => ({ name: typeof p?.name === 'string' ? redactString(p.name) : '' })) };
        continue;
      }
      if (secretEntry && k === 'value') continue;
      if (k === 'model' || k === 'modelId' || k === 'modelName') { out[k] = cleanModel(x); continue; }
      if ((k === 'jsonBody' || k === 'body') && typeof x === 'string') {
        const m = MODEL_PAIR.exec(x);
        if (m) out[k] = `{"model":"${redactString(m[1], true)}"}`;
        continue;
      }
      const c = k === 'url' && typeof x === 'string' ? publicOrigin(x) : clean(x);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  if (typeof v === 'string') return /^\s*=?\s*https?:/i.test(v) ? publicOrigin(v) : redactString(v);
  return v;
}

type Connections = NonNullable<N8nWorkflow['connections']>;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** A fresh copy of the connections with only { node, type, index }; malformed parts are dropped. */
function cleanConnections(conns: unknown): Connections {
  const out: Connections = {};
  if (!isObj(conns)) return out;
  for (const [src, outs] of Object.entries(conns)) {
    if (!isObj(outs)) continue;
    const byType: Record<string, Array<{ node: string; type?: string; index?: number }[] | null>> = {};
    for (const [type, arr] of Object.entries(outs)) {
      if (!Array.isArray(arr)) continue;
      byType[type] = arr.map((slot) =>
        Array.isArray(slot)
          ? slot.filter((c) => isObj(c) && typeof c.node === 'string').map((c) => {
              const x: { node: string; type?: string; index?: number } = { node: c.node as string };
              if (typeof c.type === 'string') x.type = c.type;
              if (typeof c.index === 'number') x.index = c.index;
              return x;
            })
          : null);
    }
    out[src] = byType;
  }
  return out;
}

/** Copy of the workflow without anything private. Allowlist: the input is not changed. */
export function sanitizeWorkflow(wf: N8nWorkflow): N8nWorkflow {
  const nodes = wf.nodes.map(n => {
    const params = { ...(n.parameters || {}) } as Record<string, unknown>;
    if (/webhook/i.test(n.type)) delete params.path;
    const out: any = { name: n.name, type: n.type, parameters: clean(params) };
    if (n.typeVersion !== undefined) out.typeVersion = n.typeVersion;
    if (n.disabled !== undefined) out.disabled = n.disabled;
    // Retry settings are a boolean and two numbers: kept, because the features record them.
    if (n.retryOnFail === true) {
      out.retryOnFail = true;
      if (typeof n.maxTries === 'number' && Number.isFinite(n.maxTries)) out.maxTries = n.maxTries;
      if (typeof n.waitBetweenTries === 'number' && Number.isFinite(n.waitBetweenTries)) out.waitBetweenTries = n.waitBetweenTries;
    }
    return out;
  });
  const out: N8nWorkflow = { nodes, connections: cleanConnections(wf.connections) };
  // id and name are kept only as text: anything else (an object, a number) could carry content the scan never needs.
  if (typeof wf.id === 'string') out.id = wf.id;
  if (typeof wf.name === 'string') out.name = wf.name;
  return out;
}
