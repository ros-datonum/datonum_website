// Launch guard: fails while any open decision is still a bracketed placeholder in shipped copy.
// Run it with `npm run prelaunch`. The default `npm test` skips it (see vitest.config.ts).
// The failure message is Ros's launch checklist: one "file: [placeholder]" line per open item.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { DISCOUNTS_CONFIRMED, PRICES, SIZE_UNIT_CONFIRMED } from '../../src/config/pricing';

const PLACEHOLDER =
  /\[(n|NIF|date|Email provider|region|10|15|5|1|Exact terms to confirm|Proposal: confirm\.|Confirm with your gestor\.|if kept|Terms to agree[^\]]*)\]/;
const GLOBAL = new RegExp(PLACEHOLDER.source, 'g');
const ROOT = join(__dirname, '..', '..');
const EXT = /\.(md|astro|ts)$/;

function files(dir: string, ext: RegExp = EXT): string[] {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((name) => {
    const p = join(abs, name);
    return statSync(p).isDirectory() ? files(relative(ROOT, p), ext) : ext.test(name) ? [p] : [];
  });
}

// Legal copy is prose, so any bracketed text that is not a Markdown link [text](url) is an open item.
const ANY_BRACKET = /\[[^\]\n]+\](?!\()/g;

// In code (.ts files) only text inside string literals is copy; `words[n]` or `a[1]` is indexing,
// and so is code inside a template literal's ${...}. A placeholder built from code, such as the
// discount's "[−10%, to confirm]", is guarded by its own flag below (DISCOUNTS_CONFIRMED).
const INTERPOLATION = /\$\{[^}]*\}/g;
const STRING_LITERAL = /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g;

function open(dir: string): string[] {
  return files(dir).flatMap((f) => {
    const text = readFileSync(f, 'utf8');
    const where = `${relative(ROOT, f)}: `;
    if (dir === 'src/content/legal') return [...text.matchAll(ANY_BRACKET)].map((m) => where + m[0]);
    if (f.endsWith('.ts')) {
      return [...text.matchAll(STRING_LITERAL)].flatMap((lit) =>
        [...lit[0].replace(INTERPOLATION, '').matchAll(GLOBAL)].map((m) => where + m[0]),
      );
    }
    return [...text.matchAll(GLOBAL)].map((m) => where + m[0]);
  });
}

test.each(['src/content/legal', 'src/components', 'src/pages', 'src/config', 'src/lib', 'src/islands', 'src/data'])(
  'no open placeholders in %s',
  (dir) => {
    const found = open(dir);
    expect(found, `Open launch items in ${dir}:\n  ${found.join('\n  ')}\n`).toEqual([]);
  },
);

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

test('the size unit is decided: AI size points or plain AI nodes', () => {
  expect(
    SIZE_UNIT_CONFIRMED,
    'The site prices S/M/L by "0–2 / 3–6 / 7–15 AI nodes", but the scanner counts size points ' +
      '(root AI node + its models + its memory + 1 for a tool set). Decide the unit (PRODUCT.md Open decisions), ' +
      'align the copy or the scanner, then set SIZE_UNIT_CONFIRMED = true in src/config/pricing.ts.\n',
  ).toBe(true);
});

test('the volume discount is confirmed', () => {
  expect(
    DISCOUNTS_CONFIRMED,
    'DISCOUNTS in src/config/pricing.ts (10% from 3 workflows, 15% from 5) is not confirmed; the scan shows ' +
      '"[−10%, to confirm]". Confirm or change it, then set DISCOUNTS_CONFIRMED = true.\n',
  ).toBe(true);
});

// Live copy that promises what plan 1 does not have (accounts, the n8n API, emailed reports,
// a currency switch, browser-only files on /custom, connected workflows as one job). Wording is
// Ros's call; see docs/launch.md §1 "Copy that promises plan 2/3 features".
const PROMISES: { phrase: RegExp; only?: string }[] = [
  { phrase: /switch the currency at the top/i },
  { phrase: /\byour account\b/i },
  { phrase: /\bn8n API\b/i },
  { phrase: /comes to your email/i },
  { phrase: /to your inbox/i },
  { phrase: /keys and pinned data are removed/i, only: 'src/pages/custom.astro' },
  { phrase: /count as one job/i },
];

test('no copy promises accounts, the n8n API, emailed reports or other plan 2/3 features', () => {
  const found = files('src', /\.(md|astro|ts)$/).flatMap((f) => {
    const rel = relative(ROOT, f);
    return readFileSync(f, 'utf8').split('\n').flatMap((line, i) =>
      PROMISES.filter((p) => (!p.only || p.only === rel) && p.phrase.test(line))
        .map((p) => `${rel}:${i + 1}: "${p.phrase.exec(line)![0]}"`));
  });
  expect(
    found,
    `Copy that promises plan 2/3 features (see docs/launch.md §1):\n  ${found.join('\n  ')}\n`,
  ).toEqual([]);
});
