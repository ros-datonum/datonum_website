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

/** Rendered legal HTML with every "[date]" replaced by the publication day; unchanged while it is unset. */
export function withLegalDate(html: string, published: string | null = LEGAL_PUBLISHED): string {
  return published ? html.replaceAll('[date]', formatLegalDate(published)) : html;
}
