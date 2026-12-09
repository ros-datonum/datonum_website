// Reads files the visitor drops on the scan. Pure functions, no Node APIs: runs in the browser.
import { LLM_HOST, type N8nWorkflow } from './scan';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;

export type ParsedFile =
  | { name: string; ok: true; workflows: N8nWorkflow[]; key: string }
  | { name: string; ok: false; error: 'too-large' | 'not-json' | 'not-workflow' };

const isWorkflow = (v: unknown): v is N8nWorkflow =>
  !!v && typeof v === 'object' && !Array.isArray(v) && Array.isArray((v as { nodes?: unknown }).nodes);

// FNV-1a, 32 bit, as 8 hex characters.
function fnv1a(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Duplicate key of one workflow: its n8n `id`, else a hash of its sorted node name+type pairs. */
export function workflowKey(wf: N8nWorkflow): string {
  if (typeof wf.id === 'string' && wf.id) return wf.id;
  const pairs = wf.nodes.map(n => `${n?.name}\u0000${n?.type}`).sort();
  return 'h' + fnv1a(pairs.join('\u0001'));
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
    const key = workflows.length === 1 ? workflowKey(workflows[0]) : workflows.map(workflowKey).sort().join('+');
    return { name: f.name, ok: true, workflows, key };
  });
}

const SECRET_NAME = /key|token|secret|password|authorization/i;
const isUrl = (v: unknown) => typeof v === 'string' && /^\s*=?\s*https?:/i.test(v);

// The scanner recognises HTTP Request nodes that call a model API by host, so such a URL
// is reduced to its public origin. Any other URL is dropped.
function publicOrigin(v: string): string | undefined {
  if (!LLM_HOST.test(v)) return undefined;
  const m = /https?:\/\/[^/\s?#"']+/i.exec(v);
  return m ? m[0] : undefined;
}

// A session key can be a secret, but the scanner needs to know whether it is fixed or an expression.
const reduceSessionKey = (v: unknown) => (typeof v === 'string' ? (v.trim().startsWith('=') ? '=' : 'fixed') : undefined);

function clean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(clean).filter(x => x !== undefined);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    // n8n header and query parameter entries are { name: 'Authorization', value: '...' }.
    const secretEntry = typeof o.name === 'string' && SECRET_NAME.test(o.name);
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(o)) {
      if (k === 'sessionKey') { const r = reduceSessionKey(x); if (r !== undefined) out[k] = r; continue; }
      if (SECRET_NAME.test(k)) continue;
      if (secretEntry && k === 'value') continue;
      const c = k === 'url' && typeof x === 'string' ? publicOrigin(x) : clean(x);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  if (typeof v === 'string' && isUrl(v)) return publicOrigin(v);
  return v;
}

/** Copy of the workflow without anything private. The input is not changed. */
export function sanitizeWorkflow(wf: N8nWorkflow): N8nWorkflow {
  const { pinData: _pin, ...rest } = wf;
  const nodes = wf.nodes.map(n => {
    const { credentials: _c, ...node } = n;
    const params = { ...(node.parameters || {}) } as Record<string, unknown>;
    if (/webhook/i.test(node.type)) delete params.path;
    return { ...node, parameters: clean(params) as Record<string, any> };
  });
  return { ...rest, nodes };
}
