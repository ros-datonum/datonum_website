// Launch guard: fails while any open decision is still a bracketed placeholder in shipped copy.
// Run it with `npm run prelaunch`. The default `npm test` skips it (see vitest.config.ts).
// The failure message is Ros's launch checklist: one "file: [placeholder]" line per open item.
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { GLOBAL, GUARD_DIRS, MECHANISM, ROOT, copyOf, files, legalOpenItems } from './support/launchGuard';
import { PRICES } from '../../src/config/pricing';
import { LEGAL_PUBLISHED, formatLegalDate } from '../../src/config/legal';

function open(dir: string): string[] {
  return files(dir).filter((f) => !MECHANISM.has(f)).flatMap((f) => {
    const where = `${relative(ROOT, f)}: `;
    if (dir === 'src/content/legal') return legalOpenItems(readFileSync(f, 'utf8')).map((m) => where + m);
    return copyOf(f).flatMap((t) => [...t.matchAll(GLOBAL)].map((m) => where + m[0]));
  });
}


test.each(GUARD_DIRS)(
  'no open placeholders in %s',
  (dir) => {
    const found = open(dir);
    expect(found, `Open launch items in ${dir}:\n  ${found.join('\n  ')}\n`).toEqual([]);
  },
);

test('LEGAL_PUBLISHED is set to the launch date', () => {
  expect(
    LEGAL_PUBLISHED,
    'The legal pages show "Last updated: [date]". Set LEGAL_PUBLISHED in src/config/legal.ts to the launch date ' +
      '(ISO, e.g. "2026-12-15") on launch day.\n',
  ).not.toBeNull();
  expect(() => formatLegalDate(LEGAL_PUBLISHED as string)).not.toThrow();
});

test('EUR and GBP are either all set or all null', () => {
  const v = Object.values(PRICES);
  for (const c of ['EUR', 'GBP'] as const) {
    expect(v.every((p) => p[c] == null) || v.every((p) => p[c] != null), `${c} prices are partly set`).toBe(true);
  }
});

test('legal text does not promise a cookie banner or "Cookie settings" link the site lacks', () => {
  const promises = files('src/content/legal').flatMap((f) => {
    const t = readFileSync(f, 'utf8');
    return [/banner/i, /Cookie settings/i].filter((r) => r.test(t)).map((r) => `${relative(ROOT, f)}: "${r.source}"`);
  });
  const footerHasLink = /Cookie settings/i.test(readFileSync(join(ROOT, 'src/components/v2/Footer.astro'), 'utf8'));
  const offending = footerHasLink ? [] : promises;
  expect(
    offending,
    `These legal sentences mention a cookie banner or "Cookie settings" footer link, but the site has none.\n` +
      `Either add the banner and the footer link, or edit those sentences:\n  ${offending.join('\n  ')}\n`,
  ).toEqual([]);
});

// v1 articles still claim case studies, fixed-price packages that no longer exist and workflows
// "we build" (PRODUCT.md forbids invented proof and that phrase). Rewrite or unpublish them.
const V1_CLAIMS = /case stud(?:y|ies)|we build|inbox desk|team answers|doc intake/gi;

test('insights articles make no case-study, v1 package or "we build" claims', () => {
  const found = files('src/content/insights').flatMap((f) =>
    readFileSync(f, 'utf8')
      .split('\n')
      .flatMap((line, i) => [...line.matchAll(V1_CLAIMS)].map((m) => `${relative(ROOT, f)}:${i + 1}: "${m[0]}"`)),
  );
  expect(
    found,
    `Insights articles with v1 claims (case studies, Inbox Desk / Team Answers / Doc Intake, "we build"):\n  ${found.join('\n  ')}\n`,
  ).toEqual([]);
});

// Live copy that promises what the site does not have (a currency switch at the top of the page, connected workflows
// as one job). Wording is Ros's call; see docs/launch.md §1 "Copy that promises features the site lacks".
// Plan 3 built the n8n API connection, inputs, delivery, the measured weeks, "It's live" and custom quotes in the
// account (behind PUBLIC_FEATURES / FEATURES, turned on at launch, docs/launch.md §6), so those phrases are no longer
// guarded.
const PROMISES: { phrase: RegExp }[] = [
  { phrase: /switch the currency at the top/i },
  { phrase: /count as one job/i },
];

test('no copy promises features the site does not have', () => {
  const found = files('src', /\.(md|astro|ts)$/).flatMap((f) => {
    const rel = relative(ROOT, f);
    return readFileSync(f, 'utf8').split('\n').flatMap((line, i) =>
      PROMISES.filter((p) => p.phrase.test(line))
        .map((p) => `${rel}:${i + 1}: "${p.phrase.exec(line)![0]}"`));
  });
  expect(
    found,
    `Copy that promises features the site lacks (see docs/launch.md §1):\n  ${found.join('\n  ')}\n`,
  ).toEqual([]);
});

// Portal copy (the account and sign-in pages, the components, the islands, the shared view modules) and the API's emails are board copy whose
// placeholders are filled from code: "[n] working days" from DELIVERY_DAYS (or the quote's days), "[5]" from REFUND_DAYS,
// "[$ amount]" from formatMinor and "[Exact terms to confirm]" from the guarantee copy (src/lib/quoteView.ts). None may ship.
const PORTAL_PLACEHOLDER = /\[(?:n|5|\$ amount|Exact terms to confirm)\]/g;

test('no portal copy or email ships a board placeholder', () => {
  const sources = [
    ...files('src/pages/account'),
    join(ROOT, 'src/pages/sign-in.astro'),
    ...files('src/components'),
    ...files('src/islands'),
    ...files('src/lib'),
    join(ROOT, 'src/layouts/Portal.astro'),
    ...files('worker', /\.ts$/),
  ];
  const found = sources.flatMap((f) =>
    copyOf(f).flatMap((t) => [...t.matchAll(PORTAL_PLACEHOLDER)].map((m) => `${relative(ROOT, f)}: ${m[0]}`)),
  );
  expect(found, `Board placeholders in portal copy or emails:\n  ${found.join('\n  ')}\n`).toEqual([]);
});
