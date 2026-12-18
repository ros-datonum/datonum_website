// Pure view logic for the <scan-block> island: state transitions, collecting scanned files,
// copy (boards Scan-States and Concept-6-Combined), row and card data, and the workflow map
// layout. No DOM here, so all of it is unit-tested.
import { keyId, parseWorkflowFiles, sanitizeWorkflow, workflowKey, MAX_FILE_BYTES, type ParsedFile } from './scanner/parse';
import { scanWorkflow, type N8nWorkflow, type Note, type ScanResult, type Size } from './scanner/scan';
import type { ClassAFacts } from './scanner/features';
import { leadSummary, type Currency, type Quote } from './scanner/summary';
import { formatPrice, guaranteeCopy, guaranteeFromLabel, guaranteedSizes, hasGuarantee, sizeList } from './quoteView';
import { DEFAULT_SETTINGS, type PublicSettings } from './settings';
import { patternFor } from '../data/patterns';
import type { IconName } from './icons';
import { noticeParts, resendLine } from './authView';

export type ParseError = 'too-large' | 'not-json' | 'not-workflow';

/* ---------- state ---------- */

export type Phase = 'idle' | 'dragging' | 'scanning' | 'result' | 'error';
type Base = 'idle' | 'result' | 'error';
export interface BlockState { phase: Phase; base: Base }
export type BlockEvent =
  | { type: 'drag-enter' }
  | { type: 'drag-leave' }
  | { type: 'start' }
  | { type: 'done'; rows: number; failed: number }
  | { type: 'reset' };

export const initialState: BlockState = { phase: 'idle', base: 'idle' };

/**
 * `base` is what the block shows under a drag or a scan. `rows` in "done" counts every
 * workflow row the block now holds (earlier drops included).
 */
export function nextState(s: BlockState, e: BlockEvent): BlockState {
  switch (e.type) {
    case 'drag-enter':
      if (s.phase === 'scanning' || s.phase === 'dragging') return s;
      return { phase: 'dragging', base: s.phase as Base };
    case 'drag-leave':
      return s.phase === 'dragging' ? { phase: s.base, base: s.base } : s;
    case 'start':
      return { phase: 'scanning', base: s.phase === 'dragging' || s.phase === 'scanning' ? s.base : (s.phase as Base) };
    case 'done': {
      if (e.rows > 0) return { phase: 'result', base: 'result' };
      if (e.failed > 0) return { phase: 'error', base: 'error' };
      return { phase: s.base, base: s.base };
    }
    case 'reset':
      return initialState;
  }
}

/* ---------- collecting files ---------- */

export interface Entry {
  file: string; name: string; key: string; wf: N8nWorkflow; result: ScanResult;
  /**
   * The export as read (it may hold secrets), kept only until its class-A facts are computed or that fails
   * (src/lib/factsClient.ts `attachFacts` always lets go of it); never saved or sent. Not set when `collect` is
   * called with `keepRaw: false`, as on /custom, which never computes facts.
   */
  raw?: N8nWorkflow;
  /** Class-A facts of this workflow (numbers and enums, no text). */
  facts?: ClassAFacts;
}
export interface FileStatus {
  name: string; error?: ParseError; duplicate?: boolean; workflows: number; hotspots: number; size: Size | null; kind: Kind | null;
}
/** An earlier row (index into `prior`) that a new export of the same n8n workflow replaces. */
export interface Replacement { index: number; entry: Entry }

/**
 * Reads, sanitizes and scans. `seen` holds the keys of every row so far; `prior` is those rows.
 * - Same key as a row so far or earlier in this batch: a duplicate, no row. A file whose
 *   workflows were all duplicates is marked `duplicate`.
 * - Same n8n id but different content (an edited re-export): replaces that row in place
 *   (`replaced`, or the batch row) instead of adding a second one.
 * - Anything else is a new row (`entries`).
 * `seen` is updated. A workflow the scanner cannot handle makes its file 'not-workflow'. `opts.limits`: the size limits the
 * sizes are read from (the islands pass their settings').
 */
export function collect(
  parsed: ParsedFile[],
  seen: Set<string>,
  prior: readonly Entry[] = [],
  opts: { keepRaw?: boolean; limits?: PublicSettings['sizeLimits'] } = {},
): { entries: Entry[]; replaced: Replacement[]; files: FileStatus[] } {
  const limits = opts.limits ?? DEFAULT_SETTINGS.sizeLimits;
  const entries: Entry[] = [];
  const replaced: Replacement[] = [];
  const files: FileStatus[] = [];
  const failed = (name: string, error: ParseError): FileStatus => ({ name, error, workflows: 0, hotspots: 0, size: null, kind: null });
  for (const p of parsed) {
    if (!p.ok) {
      files.push(failed(p.name, p.error));
      continue;
    }
    const mine: Entry[] = [];
    try {
      p.workflows.forEach((raw, i) => {
        const key = p.keys[i];
        if (seen.has(key) || entries.some((e) => e.key === key) || mine.some((e) => e.key === key)) return;
        const wf = sanitizeWorkflow(raw);
        const name = p.workflows.length === 1 ? p.name : (typeof wf.name === 'string' && wf.name.trim()) || `${p.name} · ${i + 1}`;
        mine.push({ file: p.name, name, key, wf, result: scanWorkflow(wf, limits), ...(opts.keepRaw === false ? {} : { raw }) });
      });
    } catch {
      files.push(failed(p.name, 'not-workflow'));
      continue;
    }
    for (const e of mine) {
      const id = keyId(e.key);
      const sameId = (x: Entry) => id !== null && keyId(x.key) === id;
      const inBatch = entries.findIndex(sameId);
      const earlier = inBatch < 0 ? prior.findIndex(sameId) : -1;
      if (inBatch >= 0) {
        seen.delete(entries[inBatch].key);
        entries[inBatch] = e;
      } else if (earlier >= 0) {
        const r = replaced.find((x) => x.index === earlier);
        seen.delete((r ?? { entry: prior[earlier] }).entry.key);
        if (r) r.entry = e;
        else replaced.push({ index: earlier, entry: e });
      } else entries.push(e);
      seen.add(e.key);
    }
    files.push({
      name: p.name,
      ...(mine.length === 0 ? { duplicate: true } : {}),
      workflows: mine.length,
      hotspots: mine.reduce((s, e) => s + e.result.hotspots.length, 0),
      size: mine.length === 1 ? mine[0].result.size : null,
      kind: mine.length === 1 ? kindOf(mine[0].result) : null,
    });
  }
  return { entries, replaced, files };
}

/** `rows` with the replacements applied and the new entries appended (a new array). */
export function applyCollected(rows: readonly Entry[], out: { entries: Entry[]; replaced: Replacement[] }): Entry[] {
  const next = [...rows];
  for (const r of out.replaced) next[r.index] = r.entry;
  return [...next, ...out.entries];
}

export { parseWorkflowFiles };

/* ---------- copy ---------- */

const WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
const word = (n: number) => WORDS[n] ?? String(n);
const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export const hotspotLabel = (n: number) => `${n} ${plural(n, 'cost hotspot', 'cost hotspots')}`;
export const workflowsScanned = (n: number) => `${n} ${plural(n, 'workflow', 'workflows')} scanned`;
export const countLine = (files: FileStatus[]) => `${files.filter((f) => !f.error).length} of ${files.length} files scanned`;
export const coverLine = (n: number) => `The results below cover the ${n} ${plural(n, 'workflow', 'workflows')} we could read.`;
export const totalLabel = (n: number) => (n === 1 ? 'Total to fix it' : n === 2 ? 'Total to fix both' : `Total to fix all ${word(n)}`);
export const reportNote = (n: number) =>
  `The full report covers ${n === 1 ? 'this workflow' : n === 2 ? 'both workflows' : `all ${word(n)} workflows`} and comes to your email.`;
export const ACCURACY_NOTE =
  "The scan reads your workflow's settings, not your bills, so it can miss something or flag a node that is fine. We check every hotspot against your real runs before the fix.";

const MB = Math.round(MAX_FILE_BYTES / (1024 * 1024));
const ERRORS: Record<ParseError, { title: string; text: string; skipped: string }> = {
  'not-workflow': {
    title: 'This isn’t an n8n workflow file',
    text: 'We expected the .json you get from the ⋯ menu › Download in the n8n editor. Credentials and execution exports won’t work.',
    skipped: 'Not an n8n workflow file. Skipped.',
  },
  'not-json': {
    title: 'We couldn’t read this file',
    text: 'The file looks damaged or cut off. Download the workflow from n8n again and drop the new file.',
    skipped: 'We couldn’t read this file. Skipped.',
  },
  'too-large': {
    title: 'This file is too large',
    text: `The limit is ${MB} MB per file. Download one workflow at a time, without pinned data.`,
    skipped: 'This file is too large. Skipped.',
  },
};
export const errorCopy = (e: ParseError) => ({ title: ERRORS[e].title, text: ERRORS[e].text });
export const skippedLine = (e: ParseError) => ERRORS[e].skipped;

/** The "2 of 3 files scanned" line for a file that was read. */
export function fileLine(f: FileStatus): string {
  if (f.error) return skippedLine(f.error);
  if (f.duplicate) return 'Already scanned.';
  if (f.workflows > 1) return `${f.workflows} workflows · ${hotspotLabel(f.hotspots)}`;
  if (f.kind === 'no-ai') return 'No AI nodes';
  if (f.kind === 'sub-workflow') return 'AI may run in a sub-workflow';
  return `${hotspotLabel(f.hotspots)} · size ${f.size === 'custom' ? 'custom' : f.size}`;
}

/* ---------- result kinds and rows ---------- */

export type Kind = 'hotspots' | 'no-ai' | 'sub-workflow' | 'no-hotspots';
export function kindOf(r: ScanResult): Kind {
  if (r.hotspots.length > 0) return 'hotspots';
  if (r.aiRootNodes === 0) return r.notes.some((n) => n.rule === 'sub-workflow') ? 'sub-workflow' : 'no-ai';
  return 'no-hotspots';
}

/** `guarantee`: for a priced S or M row, the short guarantee label with its spend condition ("90-day guarantee from $1,000/mo"); else null. */
export interface RowView { name: string; nodes: string; hotspots: string; hot: boolean; size: string; price: string; guarantee: string | null }
export function rowViews(entries: Entry[], q: Quote, currency: Currency, s: PublicSettings): RowView[] {
  return entries.map((e, i) => {
    const line = q.lines[i];
    const kind = kindOf(e.result);
    const hotspots = kind === 'hotspots' ? hotspotLabel(e.result.hotspots.length)
      : kind === 'no-ai' ? 'No AI nodes' : kind === 'sub-workflow' ? 'AI may run in a sub-workflow' : 'No cost hotspots';
    const size = e.result.size === 'custom' ? 'Custom' : e.result.size ?? '—';
    const price = line.price !== null ? formatPrice(line.price, currency) : line.size === 'custom' && line.hotspots > 0 ? 'Custom' : '—';
    const guarantee = line.price !== null ? guaranteeFromLabel(line.size, currency, s) : null;
    return { name: e.name, nodes: `${e.wf.nodes.length} ${plural(e.wf.nodes.length, 'node', 'nodes')}`, hotspots, hot: kind === 'hotspots', size, price, guarantee };
  });
}

/**
 * The footnote under the total when at least one priced row is S or M (null otherwise): which rows
 * the guarantee covers and its spend condition.
 */
export function guaranteeNote(q: Quote, s: PublicSettings): string | null {
  const covered = q.lines.filter((l) => l.price !== null && hasGuarantee(l.size, s));
  if (covered.length === 0) return null;
  const priced = q.lines.filter((l) => l.price !== null).length;
  const which = covered.length === priced ? (priced === 1 ? 'this fix' : 'these fixes') : `the ${sizeList(guaranteedSizes(s))} fixes`;
  return `The ${s.guarantee.days}-day payback guarantee covers ${which}. ${guaranteeCopy(s).condition}`;
}

/** Custom-size path instead of a total: a custom-size workflow to fix, or more workflows to fix at once than the settings' `sizeLimits.workflows` (10). */
export const showsCustom = (q: Quote, s: Pick<PublicSettings, 'sizeLimits'>) => q.custom || q.lines.filter((l) => l.price !== null).length > s.sizeLimits.workflows;

/* ---------- nodes ---------- */

const LC = '@n8n/n8n-nodes-langchain.';
export function iconFor(type: string): IconName {
  const t = type.startsWith(LC) ? type.slice(LC.length) : type.replace(/^n8n-nodes-base\./, '');
  if (/^(scheduleTrigger|cron|interval)$/.test(t)) return 'clock';
  if (/webhook/i.test(t)) return 'upload';
  if (type.startsWith(LC)) {
    if (/^(lm|embeddings)/.test(t)) return 'brain';
    if (/^memory/.test(t)) return 'chat';
    if (/^tool/.test(t)) return 'wrench';
    if (/outputParser/.test(t)) return 'doc';
    if (/vectorStore|retriever|document|textSplitter/.test(t)) return 'box';
    return 'brain';
  }
  if (/^(openAi|anthropic|mistralAi|perplexity)$/.test(t)) return 'brain';
  if (/^(if|filter|switch|limit|removeDuplicates|compareDatasets)$/.test(t)) return 'filter';
  if (t === 'splitInBatches') return 'loop';
  if (t === 'code' || t === 'function' || t === 'functionItem') return 'doc';
  if (t === 'httpRequest') return 'box';
  if (/gmail|emailSend|emailReadImap|microsoftOutlook/i.test(t)) return 'mail';
  if (/slack|telegram|discord|mattermost|microsoftTeams/i.test(t)) return 'chat';
  if (t === 'executeWorkflow') return 'copy';
  if (/trigger/i.test(t)) return 'arrow';
  return 'file';
}

/** Notes the scan can't decide on (reprocess-check, no-filter): shown as a quieter "Check:" line. */
export const checkNotes = (r: ScanResult): Note[] => r.notes.filter((n) => n.rule !== 'sub-workflow');
/** The text after "Check:" for one note: what the scan found, then what to check. */
export const checkLine = (n: Note) => `${n.found.replace(/\.$/, '')}. ${n.fix}`;
/** Appended to the calm "No cost hotspots" text when the workflow has a note. */
export const CALM_CHECK = 'The scan can’t see inside one step, so check the note below.';

export interface NodeItem { name: string; icon: IconName; hot: boolean; note?: string; checks?: string[] }
/**
 * Every node in file order. Hotspot nodes carry the pattern name only; the details open after the
 * email. Nodes with a note carry its "Check:" text.
 */
export function nodeList(e: Entry): NodeItem[] {
  const titles = new Map<string, string[]>();
  for (const h of e.result.hotspots) {
    const t = patternFor(h.rule).title;
    const list = titles.get(h.node) ?? [];
    if (!list.includes(t)) list.push(t);
    titles.set(h.node, list);
  }
  const subNotes = new Map(e.result.notes.filter((n) => n.rule === 'sub-workflow').map((n) => [n.node, n.found]));
  const checks = new Map<string, string[]>();
  for (const n of checkNotes(e.result)) checks.set(n.node, [...(checks.get(n.node) ?? []), checkLine(n)]);
  return e.wf.nodes.map((n) => {
    const hot = titles.get(n.name);
    const note = hot ? hot.join(' · ') : subNotes.get(n.name);
    const check = checks.get(n.name);
    return { name: n.name, icon: iconFor(n.type), hot: !!hot, ...(note ? { note } : {}), ...(check ? { checks: check } : {}) };
  });
}

export interface HotspotCard { title: string; icon: IconName; effect: string; found: string; why: string; fix: string }
export function hotspotCards(e: Entry): HotspotCard[] {
  return e.result.hotspots.map((h, i) => {
    const p = patternFor(h.rule);
    return {
      title: `${i + 1}. ${h.node}`,
      icon: p.icon,
      effect: h.effect === 'high' ? 'High effect on cost' : 'Medium effect on cost',
      found: h.found,
      why: p.body,
      fix: h.fix,
    };
  });
}

/* ---------- workflow map layout ---------- */

/** `labelW`: the width of the label's slot under the tile (centred on it); a longer name is cut with an ellipsis. */
export interface MapNode { label: string; icon: IconName; x: number; y: number; w: number; labelW: number; wide: boolean; hot: boolean }
export interface MapEdge { d: string; hot: boolean; dashed: boolean }
export interface MapLayout { nodes: MapNode[]; edges: MapEdge[]; width: number; height: number }

const TILE = 64, WIDE = 170, LABEL_W = 124, COL_GAP = 44, SUB_PITCH = 100, SUB_DROP = 180, ROW = 150, MARGIN_X = 30, MARGIN_Y = 40, LABEL_H = 44;
/** Sub-node labels sit side by side SUB_PITCH apart, so each gets the pitch less a gap, never LABEL_W. */
const LABEL_GAP = 8, SUB_LABEL_W = SUB_PITCH - LABEL_GAP;
const SUB_ORDER = ['ai_languageModel', 'ai_memory', 'ai_tool'];

type Conns = NonNullable<N8nWorkflow['connections']>;
function targets(conns: Conns | undefined, src: string): { type: string; node: string }[] {
  const out: { type: string; node: string }[] = [];
  const outs = conns && typeof conns === 'object' ? (conns as Record<string, unknown>)[src] : undefined;
  if (!outs || typeof outs !== 'object') return out;
  for (const [type, arr] of Object.entries(outs)) {
    if (!Array.isArray(arr)) continue;
    for (const slot of arr) {
      if (!Array.isArray(slot)) continue;
      for (const c of slot) if (c && typeof c === 'object' && typeof c.node === 'string') out.push({ type, node: c.node });
    }
  }
  return out;
}

/**
 * Main nodes run left to right in columns (shortest path from a source); several nodes in one
 * column stack downwards. AI sub-nodes (model, memory, tools) sit in a row under their root;
 * more than two tools fold into one "Tools ×N" tile. Back edges (loops) are not drawn.
 */
export function layoutMap(wf: N8nWorkflow, hot: Set<string>): MapLayout {
  const names = new Set(wf.nodes.map((n) => n.name));
  const byName = new Map(wf.nodes.map((n) => [n.name, n]));
  const order = new Map(wf.nodes.map((n, i) => [n.name, i]));

  // Sub-nodes: every outgoing connection is an ai_* one.
  const subOf = new Map<string, { root: string; type: string }>();
  for (const n of wf.nodes) {
    const t = targets(wf.connections, n.name).filter((x) => names.has(x.node));
    if (t.length && t.every((x) => x.type.startsWith('ai_'))) subOf.set(n.name, { root: t[0].node, type: t[0].type });
  }
  // A sub-node of a sub-node (e.g. a model for an agent tool) is drawn as a main node.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [k, v] of subOf) if (subOf.has(v.root)) { subOf.delete(k); changed = true; }
  }
  const main = wf.nodes.filter((n) => !subOf.has(n.name)).map((n) => n.name);
  const mainSet = new Set(main);
  const next = new Map<string, string[]>(main.map((m) => [m, []]));
  const hasParent = new Set<string>();
  for (const m of main)
    for (const t of targets(wf.connections, m))
      if (t.type === 'main' && mainSet.has(t.node) && t.node !== m) { next.get(m)!.push(t.node); hasParent.add(t.node); }

  // Columns by BFS; anything left (pure cycles) starts a new BFS at column 0.
  const col = new Map<string, number>();
  const bfs = (starts: string[]) => {
    const q = [...starts];
    for (const s of starts) col.set(s, 0);
    while (q.length) {
      const cur = q.shift()!;
      for (const nx of next.get(cur)!) if (!col.has(nx)) { col.set(nx, col.get(cur)! + 1); q.push(nx); }
    }
  };
  bfs(main.filter((m) => !hasParent.has(m)));
  for (const m of main) if (!col.has(m)) bfs([m]);

  // Sub tiles per root.
  type SubTile = { label: string; icon: IconName; hot: boolean; members: string[] };
  const subsFor = (root: string): SubTile[] => {
    const mine = [...subOf.entries()].filter(([, v]) => v.root === root)
      .sort((a, b) => ((SUB_ORDER.indexOf(a[1].type) + 9) % 9) - ((SUB_ORDER.indexOf(b[1].type) + 9) % 9) || order.get(a[0])! - order.get(b[0])!);
    const tools = mine.filter(([, v]) => v.type === 'ai_tool');
    const tiles: SubTile[] = [];
    for (const [name, v] of mine) {
      if (v.type === 'ai_tool' && tools.length > 2) {
        if (name !== tools[0][0]) continue;
        tiles.push({ label: `Tools ×${tools.length}`, icon: 'wrench', hot: tools.some(([t]) => hot.has(t)), members: tools.map(([t]) => t) });
      } else tiles.push({ label: name, icon: iconFor(byName.get(name)!.type), hot: hot.has(name), members: [name] });
    }
    return tiles;
  };

  const columns: string[][] = [];
  for (const m of main) (columns[col.get(m)!] ??= []).push(m);
  const widthOf = (m: string) => (byName.get(m)!.type === `${LC}agent` ? WIDE : TILE);
  const subs = new Map(main.map((m) => [m, subsFor(m)]));
  const span = (k: number) => (k ? (k - 1) * SUB_PITCH + TILE : 0);

  const nodes: MapNode[] = [];
  const edges: MapEdge[] = [];
  const pos = new Map<string, { x: number; y: number; w: number }>();
  let x = MARGIN_X, height = 0;
  for (const c of columns) {
    if (!c) continue;
    const colW = Math.max(LABEL_W, ...c.map((m) => Math.max(widthOf(m), span(subs.get(m)!.length))));
    let y = MARGIN_Y;
    for (const m of c) {
      const w = widthOf(m);
      const nx = x + (colW - w) / 2;
      pos.set(m, { x: nx, y, w });
      nodes.push({ label: m, icon: iconFor(byName.get(m)!.type), x: nx, y, w, labelW: w === WIDE ? w : LABEL_W, wide: w === WIDE, hot: hot.has(m) });
      const tiles = subs.get(m)!;
      if (tiles.length) {
        const sy = y + SUB_DROP;
        const sx0 = x + (colW - span(tiles.length)) / 2;
        tiles.forEach((t, i) => {
          const sx = sx0 + i * SUB_PITCH;
          nodes.push({ label: t.label, icon: t.icon, x: sx, y: sy, w: TILE, labelW: tiles.length > 1 ? SUB_LABEL_W : LABEL_W, wide: false, hot: t.hot });
          const rx = nx + (w * (i + 1)) / (tiles.length + 1);
          const ry = y + TILE, tx = sx + TILE / 2;
          edges.push({ d: `M${rx} ${ry} C${rx} ${ry + 56} ${tx} ${sy - 56} ${tx} ${sy}`, hot: t.hot, dashed: true });
        });
        y = sy + ROW;
      } else y += ROW;
    }
    height = Math.max(height, y - ROW + TILE + LABEL_H);
    x += colW + COL_GAP;
  }
  for (const m of main)
    for (const t of next.get(m)!) {
      if (col.get(t)! <= col.get(m)!) continue; // loop back or same column
      const a = pos.get(m)!, b = pos.get(t)!;
      const x1 = a.x + a.w, y1 = a.y + TILE / 2, x2 = b.x, y2 = b.y + TILE / 2, dx = Math.max(24, (x2 - x1) / 2);
      edges.push({ d: `M${x1} ${y1} C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`, hot: hot.has(t), dashed: false });
    }
  return { nodes, edges, width: x - COL_GAP + MARGIN_X, height: height + MARGIN_Y / 2 };
}

/* ---------- code step, saving, OAuth return (board Auth, state 4) ---------- */

export const OPEN_REPORT = 'Open the report';
/** The scan note before sign-in: what leaves the browser (docs/data-catalogue.md class A). */
export const NUMBERS_NOTE = 'Only numbers about the workflow and its prompts leave your browser, never the text.';
/** Said instead of "stays in your browser" once the visitor is signed in: the save follows the scan at once. */
export const SAVED_COPY = 'A copy without keys is saved to your account.';
export const SAVE_TOO_MANY = 'You can keep up to 200 workflows. Remove some, then try again.';
export const SAVE_TOO_LARGE = 'This scan is too big to save at once. Try fewer files.';
export const codeStepLine = (email: string) => `Enter the code we sent to ${email} to open the full report.`;
/**
 * The code step's resend control: the sign-in page's line and rules (src/lib/authView.ts). `resendIn` counts down from the
 * API's `resendAfter` (202) or a refused send's `retryAfter` (429); while it runs the line shows the wait, then the action.
 * `tooMany`: the wait comes from a 429, so the error line says so until it is over.
 */
export interface CodeResend { resendIn: number; tooMany: boolean }
export const RESEND_IDLE: CodeResend = { resendIn: 0, tooMany: false };
/** A code went out (202): wait `resendAfter` seconds before the next one. */
export const resendSent = (resendAfter: number): CodeResend => ({ resendIn: Math.max(0, Math.ceil(resendAfter)), tooMany: false });
/** A send was refused (429 too_many): wait `retryAfter` seconds (30 when the API gave none), at least one. */
export const resendRefused = (retryAfter?: number): CodeResend => ({ resendIn: Math.max(1, Math.ceil(retryAfter ?? 30)), tooMany: true });
/** One second of the countdown; the too-many notice ends with it. */
export function resendTick(r: CodeResend): CodeResend {
  if (r.resendIn <= 0) return r;
  const resendIn = r.resendIn - 1;
  return { resendIn, tooMany: resendIn > 0 && r.tooMany };
}
/**
 * What the code step shows for `r`. `wrong`: a wrong or expired code (or a failed check) is on screen; then, as on the sign-in
 * page, "Send a new code" replaces the line and may be used at once. Otherwise a new code only once the wait is over.
 */
export function resendView(r: CodeResend, wrong: boolean): { line: ReturnType<typeof resendLine>; showLine: boolean; sendNew: boolean; canSend: boolean; notice: { alert: string; wait: string } } {
  return {
    line: resendLine(r.resendIn),
    showLine: !wrong,
    sendNew: wrong,
    canSend: wrong || r.resendIn <= 0,
    notice: r.tooMany && r.resendIn > 0 ? noticeParts({ kind: 'too_many' }, r.resendIn) : { alert: '', wait: '' },
  };
}

/** Where a provider sign-in started from the scan block comes back to: the home page, with a marker. */
export const SCAN_RETURN = '/?scan=report';
export const PENDING_KEY = 'datonum:pending-scan';

/** What the browser sends to save: the file name and the sanitized workflow (`Entry.wf` is sanitized). */
export const saveItems = (entries: readonly Entry[]) => entries.map((e) => ({ fileName: e.file, workflow: e.wf, ...(e.facts ? { facts: e.facts } : {}) }));

/** The scan kept in sessionStorage while the visitor is away at Google or Microsoft. Sanitized workflows only. */
export function packPending(entries: readonly Entry[]): string {
  return JSON.stringify({ v: 1, items: entries.map((e) => ({ file: e.file, name: e.name, wf: e.wf, ...(e.facts ? { facts: e.facts } : {}) })) });
}

/** Rebuilds the rows from packPending() text (re-sanitized and re-scanned with `limits`); null if it is not one. */
export function unpackPending(text: string | null, limits: PublicSettings['sizeLimits']): Entry[] | null {
  if (!text) return null;
  try {
    const d = JSON.parse(text) as { v?: number; items?: { file?: unknown; name?: unknown; wf?: unknown; facts?: unknown }[] };
    if (d?.v !== 1 || !Array.isArray(d.items) || d.items.length === 0) return null;
    return d.items.map((i) => {
      if (typeof i.file !== 'string' || typeof i.name !== 'string') throw new Error('bad item');
      const text = JSON.stringify(i.wf);
      const [p] = parseWorkflowFiles([{ name: i.file, text, bytes: text.length }]);
      if (!p.ok) throw new Error('bad workflow');
      const wf = sanitizeWorkflow(p.workflows[0]);
      return { file: i.file, name: i.name, key: workflowKey(wf), wf, result: scanWorkflow(wf, limits), ...(i.facts && typeof i.facts === 'object' ? { facts: i.facts as ClassAFacts } : {}) };
    });
  } catch {
    return null;
  }
}
