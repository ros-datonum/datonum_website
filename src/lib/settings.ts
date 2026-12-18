// Back-office settings (plan 4, Task 1): the shape, the built-in defaults and the validation, shared by the browser and the API
// (pure: no env, no DOM). The saved copy lives in `settings_versions` (worker/lib/settings.ts); version 0 is these defaults.
import { DELIVERY_DAYS, GUARANTEE_MIN_SPEND, PRICES } from '../config/pricing';

export type Size = 'S' | 'M' | 'L';
export const SIZES: readonly Size[] = ['S', 'M', 'L'];

export interface Settings {
  /** 0 = built-in defaults (no saved row). */
  version: number;
  savedAt: number | null;
  /** Version of the last save that changed terms content; 0 = defaults. */
  termsVersion: number;
  termsUpdatedAt: number | null;
  prices: Record<Size, { USD: number; EUR: number | null; GBP: number | null }>;
  sizeLimits: { S: number; M: number; L: number; workflows: number };
  delivery: Record<Size, { min: number; max: number }>;
  guarantee: { days: number; minSpend: Record<Size, number | null> };
  inputs: { min: number; max: number; maxFileMb: number };
  marketing: { senderName: string; senderEmail: string; subject: string; text: string };
}
export type PublicSettings = Omit<Settings, 'marketing'>;
export type SettingsInput = Omit<Settings, 'version' | 'savedAt' | 'termsVersion' | 'termsUpdatedAt'>;

/**
 * `{name}` placeholders the lead email may use. `{hotspots}` carries its noun ("1 place", "4 places"); `{savingPerMonth}` is the
 * report's monthly estimate, in the currency of `{price}`; `{size}` and `{price}` are the fixed-price size and its price.
 */
export const TEMPLATE_VARS: readonly string[] = ['firstName', 'workflow', 'hotspots', 'savingPerMonth', 'size', 'price'];

/**
 * Fills the lead email template: `{name}` becomes `vars[name]` for the names in TEMPLATE_VARS. With an empty firstName, a first
 * line that is only a greeting ("Hi {firstName},") goes, with the blank lines after it, when text follows (the body, never a
 * one-line subject), so the email starts with the next paragraph. Any other `{firstName}` goes with the comma or space that
 * joins it ("Your scan, {firstName}" -> "Your scan", "{firstName}, 3 places" -> "3 places", "Hi {firstName}, thanks" ->
 * "Hi, thanks"), so a longer line keeps its text. A variable named in `missing` has no truthful value:
 * every sentence that contains it is removed (a sentence runs from the line start or the last . ! ? to the next one, or the line
 * end; "ex.", "e.g." and "i.e." do not end one), and leftover double spaces and blank lines are collapsed. Any other `{...}` is left as typed. Pure: the API's draft and
 * the Settings preview both use it.
 */
export function fillTemplate(text: string, vars: Record<string, string>, missing: readonly string[] = []): string {
  let src = noGreeting(text, vars);
  const base = src;
  if (missing.length) {
    const has = (t: string) => missing.some((m) => t.includes(`{${m}}`));
    src = src
      .split('\n')
      .map((line) => {
        const sentences = line.match(/[\s\S]*?(?:(?<!\b(?:ex|e\.g|i\.e))[.!?]+(?=\s|$)|$)/g) ?? [line];
        const kept = sentences.filter((x) => x !== '' && !has(x));
        return kept.length === sentences.filter((x) => x !== '').length ? line : kept.join('').trim();
      })
      // A line that held only removed sentences goes; a blank line the template had stays.
      .filter((l, i) => l !== '' || base.split('\n')[i] === '')
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/(\S) {2,}/g, '$1 ');
  }
  if ((vars.firstName ?? '') === '') {
    src = src
      .replace(/,[ \t]*\{firstName\}(?=[ \t]*(?:[.!?]|$))/gm, '')
      .replace(/^([ \t]*)\{firstName\}[ \t]*,[ \t]*/gm, '$1');
  }
  return src.replace(/( ?)\{(\w+)\}/g, (whole, space: string, name: string) => {
    if (!TEMPLATE_VARS.includes(name)) return whole;
    const v = vars[name] ?? '';
    return v === '' ? '' : space + v;
  });
}

/** A line that is only a greeting: one greeting word, the name, and at most a comma or mark ("Hi {firstName},"). */
const GREETING = /^\s*(?:Hi|Hello|Hey|Dear)\s+\{firstName\}\s*[,!.]?\s*$/i;

/**
 * Without a first name, a first line that is only the greeting and the blank lines after it are dropped, when more text
 * follows (so a one-line subject is never emptied); otherwise `text` as is (review M1).
 */
function noGreeting(text: string, vars: Record<string, string>): string {
  if ((vars.firstName ?? '') !== '') return text;
  const lines = text.split('\n');
  const first = lines.findIndex((l) => l.trim() !== '');
  if (first < 0 || !GREETING.test(lines[first]!)) return text;
  let next = first + 1;
  while (next < lines.length && lines[next]!.trim() === '') next += 1;
  if (next >= lines.length) return text;
  return [...lines.slice(0, first), ...lines.slice(next)].join('\n');
}

/** "5" or "14–21": a range of whole numbers as the copy prints it (delivery days, past inputs). */
export function rangeText(d: { min: number; max: number }): string {
  return d.min === d.max ? String(d.min) : `${d.min}–${d.max}`;
}

/** "5" or "14–21" from a delivery range (same text the pricing config holds today). */
export const deliveryText = rangeText;

/** Freezes `o` and everything in it: settings are shared by every request and never changed in place. */
export function deepFreeze<T>(o: T): T {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    for (const v of Object.values(o)) deepFreeze(v);
  }
  return o;
}

const range = (s: string): { min: number; max: number } => {
  const [a, b] = s.split('–').map(Number);
  return { min: a!, max: b ?? a! };
};

/** The built-in defaults (version 0), frozen: copy them (`structuredClone`) to change a value. */
export const DEFAULT_SETTINGS: Settings = deepFreeze({
  version: 0,
  savedAt: null,
  termsVersion: 0,
  termsUpdatedAt: null,
  prices: { S: { ...PRICES.S }, M: { ...PRICES.M }, L: { ...PRICES.L } },
  sizeLimits: { S: 2, M: 6, L: 15, workflows: 10 },
  delivery: { S: range(DELIVERY_DAYS.S), M: range(DELIVERY_DAYS.M), L: range(DELIVERY_DAYS.L) },
  guarantee: { days: 90, minSpend: { ...GUARANTEE_MIN_SPEND } },
  inputs: { min: 10, max: 20, maxFileMb: 8 },
  marketing: {
    senderName: 'Datonum',
    senderEmail: 'hello@datonum.com',
    subject: 'Your {workflow} scan: {hotspots} to cut the AI bill',
    text: [
      'Hi {firstName},',
      '',
      "You scanned {workflow} on datonum.com. The scan found {hotspots} where it spends more on AI than it needs to. By our estimate that's about {savingPerMonth} a month.",
      '',
      'We fix this kind of workflow for a fixed price: size {size}, {price} ex. VAT. You send a few past inputs, we send back the fixed workflow with a report, and you check the result before it goes live.',
      '',
      'Questions? Just reply to this email. Or order the fix from your account.',
      '',
      'Ros',
      'Datonum',
    ].join('\n'),
  },
});

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

export function validateSettings(input: unknown): { ok: true; value: SettingsInput } | { ok: false; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const o: Obj = isObj(input) ? input : {};
  const sub = (k: string): Obj => (isObj(o[k]) ? (o[k] as Obj) : {});

  const prices = sub('prices');
  const outPrices = {} as SettingsInput['prices'];
  for (const s of SIZES) {
    const p = isObj(prices[s]) ? (prices[s] as Obj) : {};
    const row = { USD: 0, EUR: null, GBP: null } as SettingsInput['prices'][Size];
    if (isInt(p.USD, 1, 100_000)) row.USD = p.USD;
    else errors[`prices.${s}.USD`] = 'Whole number from 1 to 100,000.';
    for (const cur of ['EUR', 'GBP'] as const) {
      const v = p[cur];
      if (v === null) row[cur] = null;
      else if (isInt(v, 1, 100_000)) row[cur] = v;
      else errors[`prices.${s}.${cur}`] = 'Whole number from 1 to 100,000, or empty.';
    }
    outPrices[s] = row;
  }

  const sl = sub('sizeLimits');
  const limits = { S: 0, M: 0, L: 0, workflows: 0 };
  let limitsOk = true;
  for (const k of ['S', 'M', 'L'] as const) {
    if (isInt(sl[k], 1, 100)) limits[k] = sl[k] as number;
    else limitsOk = false;
  }
  if (!limitsOk || !(limits.S < limits.M && limits.M < limits.L)) errors.sizeLimits = 'Whole numbers with S below M below L, each from 1 to 100.';
  if (isInt(sl.workflows, 2, 50)) limits.workflows = sl.workflows;
  else errors['sizeLimits.workflows'] = 'Whole number from 2 to 50.';

  const dl = sub('delivery');
  const delivery = {} as SettingsInput['delivery'];
  for (const s of SIZES) {
    const d = isObj(dl[s]) ? (dl[s] as Obj) : {};
    if (isInt(d.min, 1, 90) && isInt(d.max, 1, 90) && d.min <= d.max) delivery[s] = { min: d.min, max: d.max };
    else {
      errors[`delivery.${s}`] = 'Whole days, 1 to 90, with min at most max.';
      delivery[s] = { min: 0, max: 0 };
    }
  }

  const g = sub('guarantee');
  const ms = isObj(g.minSpend) ? (g.minSpend as Obj) : {};
  const guarantee: SettingsInput['guarantee'] = { days: 0, minSpend: { S: null, M: null, L: null } };
  if (isInt(g.days, 30, 365)) guarantee.days = g.days;
  else errors['guarantee.days'] = 'Whole number of days, 30 to 365.';
  for (const s of SIZES) {
    const v = ms[s];
    if (v === null) guarantee.minSpend[s] = null;
    else if (isInt(v, 0, 1_000_000)) guarantee.minSpend[s] = v;
    else errors[`guarantee.minSpend.${s}`] = 'Whole number from 0 to 1,000,000, or empty for no guarantee.';
  }

  const inp = sub('inputs');
  const inputs = { min: 0, max: 0, maxFileMb: 0 };
  if (isInt(inp.min, 1, 200) && isInt(inp.max, 1, 200) && inp.min <= inp.max) {
    inputs.min = inp.min;
    inputs.max = inp.max;
  } else {
    if (!isInt(inp.min, 1, 200)) errors['inputs.min'] = 'Whole number from 1 to 200.';
    if (!isInt(inp.max, 1, 200)) errors['inputs.max'] = 'Whole number from 1 to 200.';
    else if (isInt(inp.min, 1, 200)) errors['inputs.max'] = 'Must be at least the minimum.';
  }
  if (isInt(inp.maxFileMb, 1, 8)) inputs.maxFileMb = inp.maxFileMb;
  else errors['inputs.maxFileMb'] = 'Whole number of MB from 1 to 8.';

  const m = sub('marketing');
  const marketing = { senderName: '', senderEmail: '', subject: '', text: '' };
  const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
  const name = str(m.senderName)?.trim() ?? '';
  // The name goes into the From header as a display name: no quote, angle bracket or line break can break out of it.
  if (name.length < 1 || name.length > 60) errors['marketing.senderName'] = '1 to 60 characters.';
  else if (/[<>"\r\n]/.test(name)) errors['marketing.senderName'] = 'No <, > or " and no line breaks.';
  else marketing.senderName = name;
  const email = str(m.senderEmail)?.trim() ?? '';
  if (/^[^@\s]+@datonum\.com$/i.test(email)) marketing.senderEmail = email;
  else errors['marketing.senderEmail'] = 'An @datonum.com address.';
  const unknownVars = (t: string): string[] => [...t.matchAll(/\{([^{}]*)\}/g)].map((x) => x[1]!).filter((n) => !TEMPLATE_VARS.includes(n));
  const subject = str(m.subject)?.trim() ?? '';
  if (subject.length < 1 || subject.length > 150) errors['marketing.subject'] = '1 to 150 characters.';
  else if (unknownVars(subject).length) errors['marketing.subject'] = `Unknown variable {${unknownVars(subject)[0]}}.`;
  else marketing.subject = subject;
  const text = str(m.text) ?? '';
  if (text.length < 1 || text.length > 5000) errors['marketing.text'] = '1 to 5,000 characters.';
  else if (unknownVars(text).length) errors['marketing.text'] = `Unknown variable {${unknownVars(text)[0]}}.`;
  else marketing.text = text;

  if (Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, value: { prices: outPrices, sizeLimits: limits, delivery, guarantee, inputs, marketing } };
}

/** W4: true when a value the Terms print changes: guarantee (days, minimum spends, covered sizes), delivery days, input counts. */
export function termsChanged(a: SettingsInput, b: SettingsInput): boolean {
  if (a.guarantee.days !== b.guarantee.days || a.inputs.min !== b.inputs.min || a.inputs.max !== b.inputs.max) return true;
  return SIZES.some(
    (s) => a.guarantee.minSpend[s] !== b.guarantee.minSpend[s] || a.delivery[s].min !== b.delivery[s].min || a.delivery[s].max !== b.delivery[s].max,
  );
}

export function publicSettings(s: Settings): PublicSettings {
  const { marketing: _marketing, ...rest } = s;
  return rest;
}

/** The size band of an AI-node count: 0 → null (nothing to fix), above L → 'custom'. */
export function sizeFor(points: number, limits: Settings['sizeLimits']): Size | 'custom' | null {
  if (!(points > 0)) return null;
  if (points <= limits.S) return 'S';
  if (points <= limits.M) return 'M';
  if (points <= limits.L) return 'L';
  return 'custom';
}
