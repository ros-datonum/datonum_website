// Monthly cost estimate per hotspot, now and after the fix. Used by the report "in dollars".
// Inputs the scan cannot know (runs, items, history) come from the n8n connection or from the client.
import { priceOf, SMALL_ALTERNATIVE, PRICES, type Price } from './prices';
import type { N8nWorkflow, ScanResult, RuleId } from './scan';

export interface EstimateContext {
  itemsPerRun?: number; inputTokensPerItem?: number; labelOutputTokens?: number; openOutputTokens?: number;
  agentSteps?: number; toolResultTokens?: number; messageTokens?: number; historyFill?: number;
  newItemsShare?: number | null; fixedWindow?: number; fixedRunsPerMonth?: number; runsPerMonth?: number;
}
interface Setup {
  runs: number; items: number; price: Price; promptTokens: number; toolTokens: number; tools: number; steps: number;
  toolResultTokens: number; window: number; historyFill: number; messageTokens: number; inputTokens: number; outputTokens: number;
}
export interface NodeEstimate {
  node: string; missing?: string; model?: string; runsPerMonth?: number; nowPerMonth?: number; afterPerMonth?: number;
  hotspots?: Array<{ rule: RuleId; node: string; savePerMonth: number; needs?: string }>;
}
export interface Estimate { nowPerMonth: number; afterPerMonth: number; nodes: NodeEstimate[]; assumptions: typeof DEFAULTS & EstimateContext }

export const DEFAULTS = {
  itemsPerRun: 1,          // items that reach the AI node per run
  inputTokensPerItem: 250, // the item's own text (a ticket, a post)
  labelOutputTokens: 15,
  openOutputTokens: 150,   // measured 38-66 on the lab demos; kept higher for real texts
  agentSteps: 2,           // model calls per item for an agent with tools (measured 1.8 on demo 1)
  toolResultTokens: 130,   // what each tool call adds to the next step (measured ~127 on demo 1)
  messageTokens: 60,       // one message in chat memory; n8n's window counts exchanges (2 messages)
  historyFill: 0.6,        // how full the memory window is on average
  newItemsShare: null as number | null,     // share of items per run that are new; null = unknown, no dollar figure for rule 5
  fixedWindow: 6,
  fixedRunsPerMonth: 2880, // every 15 minutes
};

const tok = (s: unknown) => Math.round(String(s || '').length / 4);

// One root AI node's monthly cost under a given setup.
function nodeCost(s: Setup): number {
  const steps = s.tools > 0 ? s.steps : 1;
  const memory = Math.round(s.window * 2 * s.historyFill * s.messageTokens);
  const perStepIn = s.promptTokens + s.toolTokens + memory + s.inputTokens;
  const inTok = steps * perStepIn + (steps - 1) * s.toolResultTokens * steps / 2;
  const outTok = s.outputTokens + (steps - 1) * 40;
  const calls = s.runs * s.items;
  return calls * (inTok * s.price.input + outTok * s.price.output) / 1e6;
}

export function estimateCosts(wf: N8nWorkflow, scan: ScanResult, ctx: EstimateContext = {}): Estimate {
  const c = { ...DEFAULTS, ...ctx } as typeof DEFAULTS & EstimateContext;
  const byName = Object.fromEntries(wf.nodes.map(n => [n.name, n]));
  const results: NodeEstimate[] = [];
  for (const root of scan.roots) {
    const model = root.model ? priceOf(root.model) : null;
    const runs = ctx.runsPerMonth ?? root.runsPerMonth;
    if (!model || !runs) { results.push({ node: root.name, missing: !model ? 'model price' : 'runs per month' }); continue; }
    const base: Setup = {
      runs, items: c.itemsPerRun, price: model,
      promptTokens: tok(root.prompt), toolTokens: root.toolTokens, tools: root.tools,
      steps: c.agentSteps, toolResultTokens: c.toolResultTokens,
      window: root.window, historyFill: c.historyFill, messageTokens: c.messageTokens,
      inputTokens: c.inputTokensPerItem, outputTokens: root.labelTask ? c.labelOutputTokens : c.openOutputTokens,
    };
    const fixes: Record<RuleId, (s: Setup) => Setup> = {
      'large-model': s => ({ ...s, price: priceOf(SMALL_ALTERNATIVE[model.provider])! }),
      'many-tools': s => root.labelTask ? { ...s, tools: 0, toolTokens: 0, promptTokens: Math.min(s.promptTokens, 150) }
                                        : { ...s, toolTokens: Math.round(s.toolTokens * Math.min(1, 2 / Math.max(1, s.tools)) * 0.6), tools: Math.min(2, s.tools) },
      'long-memory': s => ({ ...s, window: Math.min(s.window, c.fixedWindow) }),
      // Not priced: on demo 1 the agent made 1.8 calls per ticket even with "be thorough", so the saving needs real steps from executions.
      'tool-push': s => s,
      'fast-schedule': s => ({ ...s, runs: Math.min(s.runs, c.fixedRunsPerMonth) }),
      'reprocess': s => c.newItemsShare == null ? s : ({ ...s, items: s.items * c.newItemsShare! }),
    };
    const mine = scan.hotspots.filter(h => h.node === root.name || h.target === root.name || root.subNodes.includes(h.node));
    const now = nodeCost(base);
    let all = base;
    for (const h of mine) if (fixes[h.rule]) all = fixes[h.rule](all);
    const after = nodeCost(all);
    // Saving of each fix on its own, scaled so the parts add up to the node's total saving.
    const solo = mine.map(h => ({ h, save: fixes[h.rule] ? Math.max(0, now - nodeCost(fixes[h.rule](base))) : 0 }));
    const soloSum = solo.reduce((a, x) => a + x.save, 0) || 1;
    results.push({
      node: root.name, model: model.key, runsPerMonth: runs, nowPerMonth: round(now), afterPerMonth: round(after),
      hotspots: solo.map(({ h, save }) => ({ rule: h.rule, node: h.node, savePerMonth: round((now - after) * save / soloSum), needs: h.rule === 'reprocess' && c.newItemsShare == null ? 'share of new items per run' : h.rule === 'tool-push' ? 'agent steps per item from executions' : undefined })),
    });
  }
  const now = results.reduce((a, r) => a + (r.nowPerMonth || 0), 0), after = results.reduce((a, r) => a + (r.afterPerMonth || 0), 0);
  return { nowPerMonth: round(now), afterPerMonth: round(after), nodes: results, assumptions: c };
}
const round = (x: number) => Math.round(x * 100) / 100;
export { PRICES };
