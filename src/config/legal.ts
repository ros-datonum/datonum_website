import { formatPrice, guaranteedSizes, sizeList, unguaranteedSizes } from '../lib/quoteView';
import { rangeText, type PublicSettings } from '../lib/settings';

// The day the legal pages are published, as an ISO date ('2026-12-15'). Set it on launch day:
// every "Last updated: [date]" in src/content/legal/ then shows it ("15 December 2026").
// While it is null the pages show "[date]" and `npm run prelaunch` fails.
export const LEGAL_PUBLISHED: string | null = null;

/** "2026-12-09" -> "9 December 2026". Throws on anything that is not a real ISO date. */
export function formatLegalDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!m || !d || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
    throw new Error(`LEGAL_PUBLISHED in src/config/legal.ts is not an ISO date (YYYY-MM-DD): ${iso}`);
  }
  return new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(d);
}

/** The day (Madrid time) of a settings save, as an ISO date. */
const isoDay = (ms: number): string => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Madrid', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);

/** The "Last updated" day: the later of LEGAL_PUBLISHED and the last save that changed the Terms; null when neither is set. */
export function legalDate(published: string | null, termsUpdatedAt: number | null): string | null {
  const saved = termsUpdatedAt === null ? null : isoDay(termsUpdatedAt);
  if (published && saved) return published > saved ? published : saved;
  return published ?? saved;
}

/** The `{{name}}` tokens the legal Markdown may use, and what each prints for these settings. */
export function legalValues(s: Pick<PublicSettings, 'delivery' | 'guarantee' | 'inputs'>): Record<string, string> {
  const covered = guaranteedSizes(s);
  const uncovered = unguaranteedSizes(s);
  const spend = covered.map((size, i) => `${formatPrice(s.guarantee.minSpend[size] ?? 0, 'USD')} or more a month for an ${size} fix`).join(', or ');
  return {
    guaranteeDays: String(s.guarantee.days),
    claimWindowEndDay: String(s.guarantee.days + 30),
    guaranteedSizes: covered.length > 1 ? `${covered.slice(0, -1).join(', ')} or ${covered.at(-1)}` : covered.join(''),
    spendCondition: covered.length ? `${spend} (or the same in EUR or GBP)` : '',
    uncoveredSentence: uncovered.length ? `${sizeList(uncovered)} fixes and fixes under a custom quote have no payback guarantee.` : 'Fixes under a custom quote have no payback guarantee.',
    deliveryS: rangeText(s.delivery.S),
    deliveryM: rangeText(s.delivery.M),
    deliveryL: rangeText(s.delivery.L),
    inputsRange: rangeText(s.inputs),
  };
}

/** Rendered legal HTML with the settings' values filled into every `{{name}}` token and "[date]" replaced by the "Last updated" day. */
export function withLegalValues(html: string, s: PublicSettings, published: string | null = LEGAL_PUBLISHED): string {
  const values = legalValues(s);
  const on = guaranteedSizes(s).length > 0;
  // <!--guarantee:on-->…<!--/guarantee:on--> stays only while some size has a guarantee, <!--guarantee:off-->…<!--/guarantee:off--> only while none has.
  const gated = html
    .replace(/<!--guarantee:(on|off)-->\n?([\s\S]*?)<!--\/guarantee:\1-->\n?/g, (_m, kind: string, body: string) => ((kind === 'on') === on ? body : ''));
  const filled = gated.replace(/\{\{(\w+)\}\}/g, (token, name: string) => values[name] ?? token);
  // A heading id is the slug of its text, so a token in a heading leaves "guaranteedays" in the id: put the value there too.
  const slugged = filled.replace(/ id="([^"]*)"/g, (_m, id: string) => {
    const fixed = Object.entries(values).reduce((acc, [name, v]) => acc.replace(name.toLowerCase(), v.toLowerCase().replace(/[^a-z0-9]+/g, '-')), id);
    return ` id="${fixed}"`;
  });
  const date = legalDate(published, s.termsUpdatedAt);
  return date ? slugged.replaceAll('[date]', formatLegalDate(date)) : slugged;
}
