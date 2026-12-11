// Model list prices, USD per 1M tokens (standard tier, short context).
// Sources, checked 5 Dec 2026: developers.openai.com/api/docs/pricing, claude.com/pricing,
// ai.google.dev/gemini-api/docs/pricing. Keep this table in the back-office settings and review it monthly.
// Version of this table: bump it with every change, so stored estimates stay explainable (data catalogue H).
export const PRICES_VERSIONS = ['2026-12-05'] as const;
export const PRICES_V: string = PRICES_VERSIONS[PRICES_VERSIONS.length - 1];
export type Provider = 'openai' | 'anthropic' | 'google';
export interface Price { key: string; provider: Provider; input: number; output: number }

export const PRICES: Record<string, [number, number]> = {
  // OpenAI
  'gpt-6.2-astra': [8.00, 40.00], 'gpt-6-astra': [10.00, 50.00], 'gpt-6.2-sol': [2.00, 10.00], 'gpt-6.1-sol': [2.00, 10.00],
  'gpt-6-sol': [2.00, 10.00], 'gpt-6.1-terra': [1.00, 5.00], 'gpt-6-luna': [0.10, 0.50],
  'gpt-5.6-sol': [5.00, 30.00], 'gpt-5.6-terra': [2.00, 12.00], 'gpt-5.6-luna': [0.20, 1.20],
  'gpt-5.5': [5.00, 30.00], 'gpt-5.4': [2.50, 15.00], 'gpt-5.4-mini': [0.75, 4.50], 'gpt-5.4-nano': [0.20, 1.25],
  'gpt-5.2': [1.75, 14.00], 'gpt-5.1': [1.25, 10.00], 'gpt-5': [1.25, 10.00], 'gpt-5-mini': [0.25, 2.00], 'gpt-5-nano': [0.05, 0.40],
  'gpt-4.1': [2.00, 8.00], 'gpt-4.1-mini': [0.40, 1.60], 'gpt-4.1-nano': [0.10, 0.40],
  'gpt-4o': [2.50, 10.00], 'gpt-4o-mini': [0.15, 0.60], 'o3': [2.00, 8.00],
  // Anthropic
  'claude-fable-5-2': [8.00, 40.00], 'claude-opus-5-5': [4.00, 20.00], 'claude-sonnet-5-5': [2.00, 10.00], 'claude-haiku-5-5': [0.10, 0.50],
  'claude-opus-5': [5.00, 25.00], 'claude-sonnet-5': [2.00, 10.00], 'claude-opus-4': [5.00, 25.00],
  'claude-sonnet-4': [3.00, 15.00], 'claude-haiku-4-5': [1.00, 5.00],
  // Google
  'gemini-3.1-pro': [2.00, 12.00], 'gemini-2.5-pro': [1.25, 10.00], 'gemini-3.5-flash': [1.50, 9.00], 'gemini-3-flash': [0.50, 3.00],
  'gemini-2.5-flash': [0.30, 2.50], 'gemini-3.1-flash-lite': [0.25, 1.50], 'gemini-2.5-flash-lite': [0.10, 0.40], 'gemini-2.0-flash-lite': [0.075, 0.30],
};
// The cheaper model we would suggest for short, fixed answers, per provider.
export const SMALL_ALTERNATIVE: Record<Provider, string> = { openai: 'gpt-5-mini', anthropic: 'claude-haiku-5-5', google: 'gemini-2.5-flash-lite' };

// Turn "openai/gpt-4.1-2025-04-14", "models/gemini-2.5-pro-preview", "claude-3-7-sonnet-latest" into a table key.
export function priceOf(raw: unknown): Price | null {
  if (!raw) return null;
  let m = String(raw).toLowerCase().trim().replace(/^.*\//, '').replace(/-(latest|preview(-[\w-]+)?|\d{4}-\d{2}-\d{2}|\d{8})$/g, '').replace(/-(latest|preview)$/, '');
  m = m.replace(/^claude-(\d)-(\d)-(sonnet|opus|haiku)/, 'claude-$3-$1-$2').replace(/^claude-(\d)-(sonnet|opus|haiku)/, 'claude-$2-$1');
  const keys = Object.keys(PRICES).sort((a, b) => b.length - a.length);
  const key = keys.find(k => m === k) || keys.find(k => m.startsWith(k + '-') || m.startsWith(k));
  if (!key) return null;
  const provider: Provider = key.startsWith('claude') ? 'anthropic' : key.startsWith('gemini') ? 'google' : 'openai';
  return { key, provider, input: PRICES[key][0], output: PRICES[key][1] };
}
