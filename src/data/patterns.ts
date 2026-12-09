// The six cost patterns the scan looks for (board Concept-6-Combined). Used by the Patterns
// section and by the scan result, where `body` is the "Why it adds to your bill" text.
import type { RuleId } from '../lib/scanner/scan';

export const PATTERNS = [
  { id: 'large-model', icon: 'chip', mult: '× price per token', title: 'Large model on a simple task', body: 'A large model costs far more per call for a label a small model gets right.', where: 'In Chat Model nodes. The fix:', fix: 'A small model for the label, the large one only where it matters.' },
  { id: 'many-tools', icon: 'tool', mult: '× tools × steps', title: 'Agent with many tools', body: 'Every tool description is sent again on each agent step.', where: 'In AI Agent nodes. The fix:', fix: 'Only the tools this step needs, with short descriptions.' },
  { id: 'long-memory', icon: 'memory', mult: '× history length', title: 'Long chat memory', body: 'Each call resends the stored history, so cost grows with every message.', where: 'In Memory nodes. The fix:', fix: 'One session per conversation and a short window.' },
  { id: 'fast-schedule', icon: 'schedule', mult: '× 43,200 runs', title: 'Fast schedule', body: 'A one-minute trigger runs 43,200 times a month.', where: 'In Trigger nodes. The fix:', fix: 'A schedule that matches how often data changes.' },
  { id: 'reprocess', icon: 'repeat', mult: '× items per run', title: 'Old items processed again', body: 'The same posts or emails go through the model on every run.', where: 'In Loop, Code nodes. The fix:', fix: 'Only new items reach the model.' },
  { id: 'no-filter', icon: 'filter', mult: '× items reaching AI', title: 'No filter before AI', body: 'Items that need no model still reach the model.', where: 'In IF, Filter nodes. The fix:', fix: 'A filter drops items that need no model.' },
] as const;

export type Pattern = (typeof PATTERNS)[number];

/** The pattern behind a hotspot rule. "tool-push" (instructions that push extra tool calls) is part of "Agent with many tools". */
export function patternFor(rule: RuleId): Pattern {
  const id = rule === 'tool-push' ? 'many-tools' : rule;
  return PATTERNS.find((p) => p.id === id) ?? PATTERNS[1];
}
