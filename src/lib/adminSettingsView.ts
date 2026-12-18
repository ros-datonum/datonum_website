// Pure view logic for the back office Settings page (plan 4, Task 14): the form as text fields, its conversion to and from the
// settings shape, the version and site-update lines, and the lead email preview. No DOM, so it is unit-tested; the island
// (src/islands/AdminSettings.ts) renders it. Validation itself is `validateSettings` (src/lib/settings.ts), the same code the
// API runs, so a client-side check gives the server's messages.
import { adminDateTime } from './adminView';
import { fillTemplate, SIZES, validateSettings, type SettingsInput } from './settings';

/** Every field as the text in its box, keyed like `validateSettings` names it ('prices.S.USD', 'delivery.M.max', 'marketing.text'). */
export type SettingsForm = Record<string, string>;

const CURRENCIES = ['USD', 'EUR', 'GBP'] as const;
const txt = (n: number | null): string => (n === null ? '' : String(n));

/** The boxes' text for a settings value (empty = a nullable value that is not set). */
export function formFromSettings(s: SettingsInput): SettingsForm {
  const f: SettingsForm = {};
  for (const z of SIZES) {
    for (const c of CURRENCIES) f[`prices.${z}.${c}`] = txt(s.prices[z][c]);
    f[`sizeLimits.${z}`] = txt(s.sizeLimits[z]);
    f[`delivery.${z}.min`] = txt(s.delivery[z].min);
    f[`delivery.${z}.max`] = txt(s.delivery[z].max);
    f[`guarantee.minSpend.${z}`] = txt(s.guarantee.minSpend[z]);
  }
  f['sizeLimits.workflows'] = txt(s.sizeLimits.workflows);
  f['guarantee.days'] = txt(s.guarantee.days);
  f['inputs.min'] = txt(s.inputs.min);
  f['inputs.max'] = txt(s.inputs.max);
  f['inputs.maxFileMb'] = txt(s.inputs.maxFileMb);
  for (const k of ['senderName', 'senderEmail', 'subject', 'text'] as const) f[`marketing.${k}`] = s.marketing[k];
  return f;
}

/** "1,690" / " 12 " → 1690 / 12; an empty box → null when it may be empty; anything else → NaN (which validation rejects). */
function whole(text: string | undefined, nullable: boolean): number | null {
  const t = (text ?? '').replace(/[,\s]/g, '');
  if (t === '') return nullable ? null : NaN;
  return /^\d+$/.test(t) ? Number(t) : NaN;
}

/** The form as an unvalidated settings object (what `validateSettings` takes). */
export function inputFromForm(f: SettingsForm): unknown {
  const prices: Record<string, unknown> = {};
  const delivery: Record<string, unknown> = {};
  const minSpend: Record<string, unknown> = {};
  for (const z of SIZES) {
    prices[z] = { USD: whole(f[`prices.${z}.USD`], false), EUR: whole(f[`prices.${z}.EUR`], true), GBP: whole(f[`prices.${z}.GBP`], true) };
    delivery[z] = { min: whole(f[`delivery.${z}.min`], false), max: whole(f[`delivery.${z}.max`], false) };
    minSpend[z] = whole(f[`guarantee.minSpend.${z}`], true);
  }
  return {
    prices,
    sizeLimits: { S: whole(f['sizeLimits.S'], false), M: whole(f['sizeLimits.M'], false), L: whole(f['sizeLimits.L'], false), workflows: whole(f['sizeLimits.workflows'], false) },
    delivery,
    guarantee: { days: whole(f['guarantee.days'], false), minSpend },
    inputs: { min: whole(f['inputs.min'], false), max: whole(f['inputs.max'], false), maxFileMb: whole(f['inputs.maxFileMb'], false) },
    marketing: { senderName: f['marketing.senderName'] ?? '', senderEmail: f['marketing.senderEmail'] ?? '', subject: f['marketing.subject'] ?? '', text: f['marketing.text'] ?? '' },
  };
}

/** Checks the form with the API's own rules: the settings to send, or the error message per error key. */
export function checkForm(f: SettingsForm): { ok: true; value: SettingsInput } | { ok: false; errors: Record<string, string> } {
  return validateSettings(inputFromForm(f));
}

/**
 * The place an error message is shown for a field. Fields that are checked together share one: the three size limits
 * ('sizeLimits'), a size's delivery range ('delivery.S'). The error keys of `validateSettings` are slots already.
 */
export function slotOf(fieldKey: string): string {
  if (/^sizeLimits\.[SML]$/.test(fieldKey)) return 'sizeLimits';
  const d = /^(delivery\.[SML])\.(min|max)$/.exec(fieldKey);
  return d ? d[1]! : fieldKey;
}

/** The fields whose box is marked invalid for an error on `slot`. */
export const fieldsOfSlot = (form: SettingsForm, slot: string): string[] => Object.keys(form).filter((k) => slotOf(k) === slot);

/** True when the text of any box differs. */
export const formDirty = (a: SettingsForm, b: SettingsForm): boolean => Object.keys(a).some((k) => a[k] !== b[k]);

/** "Version 3 · saved 4 Dec 2026, 14:05 by hello@datonum.com", or the built-in defaults line before the first Save. */
export function versionLine(version: number, savedAt: number | null, savedBy: string | null): string {
  if (version === 0 || savedAt === null) return 'Built-in defaults · nothing saved yet';
  return `Version ${version} · saved ${adminDateTime(savedAt)}${savedBy ? ` by ${savedBy}` : ''}`;
}

/** GET /api/admin/settings' `deploy`: the rebuild state of the latest saved version. */
export interface DeployInfo { version: number; requestedAt: number | null; error: string | null; runsUrl: string }

/** A short internal message for a deploy error code (worker/lib/deploy.ts). */
export function deployErrorText(code: string): string {
  if (code === 'no_token') return 'no GitHub token is set on the server';
  if (code === 'bad_repo') return 'the GitHub repository setting is not valid';
  if (code === 'network') return 'GitHub could not be reached';
  if (code === 'internal') return 'the request went out but its result could not be stored';
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `GitHub answered ${http[1]}`;
  return 'something went wrong';
}

export type DeployView =
  | { kind: 'none'; text: string }
  | { kind: 'started'; text: string; runsUrl: string }
  | { kind: 'error'; text: string };

/** The site status above the form. */
export function deployView(d: DeployInfo | null): DeployView {
  if (!d) return { kind: 'none', text: 'Nothing saved yet. A Save starts a site update.' };
  if (d.error) return { kind: 'error', text: `Settings saved, but the site update did not start: ${deployErrorText(d.error)}. The public pages still show the previous values.` };
  if (d.requestedAt === null) return { kind: 'none', text: 'No site update has been requested for this version.' };
  return { kind: 'started', text: `Site update started ${adminDateTime(d.requestedAt)}`, runsUrl: d.runsUrl };
}

/** The notice under the form when the change touches the Terms. */
export const TERMS_NOTICE = 'This changes the Terms. New orders accept the new version.';

/** The variables the lead email may use, with what each one is (the same names as TEMPLATE_VARS). */
export const VARIABLE_HELP: readonly { name: string; help: string }[] = [
  { name: 'firstName', help: "the client's first name" },
  { name: 'workflow', help: "the scanned workflow's name" },
  { name: 'hotspots', help: 'how many places waste AI spend, with the noun ("3 places")' },
  { name: 'savingPerMonth', help: "the report's monthly estimate, in the price's currency" },
  { name: 'size', help: 'the fixed-price size: S, M or L' },
  { name: 'price', help: "that size's price, ex. VAT" },
];

/**
 * Example values for the preview (labelled "Example" on the page). The price is the form's own M price when it is a number. The
 * saving and the price are in one currency (USD here), as the real email writes the saving in the price's currency (`estimateIn`).
 */
export function exampleVars(f: SettingsForm): Record<string, string> {
  const m = whole(f['prices.M.USD'], false);
  return {
    firstName: 'Alex', workflow: 'Support triage', hotspots: '3 places', savingPerMonth: '$420', size: 'M',
    price: m !== null && Number.isFinite(m) && m > 0 ? `$${m.toLocaleString('en-US')}` : '$690',
  };
}

/** The lead email's subject and text with the example values filled in. */
export function previewEmail(f: SettingsForm): { subject: string; text: string } {
  const vars = exampleVars(f);
  return { subject: fillTemplate(f['marketing.subject'] ?? '', vars), text: fillTemplate(f['marketing.text'] ?? '', vars) };
}
