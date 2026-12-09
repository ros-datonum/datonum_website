// Launch guard: fails while any open decision is still a bracketed placeholder in shipped copy.
// Run it with `npm run prelaunch`. The default `npm test` skips it (see vitest.config.ts).
// The failure message is Ros's launch checklist: one "file: [placeholder]" line per open item.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PRICES } from '../../src/config/pricing';

const PLACEHOLDER =
  /\[(n|NIF|date|Email provider|region|10|15|5|1|Exact terms to confirm|Proposal: confirm\.|Confirm with your gestor\.|if kept|Terms to agree[^\]]*)\]/;
const GLOBAL = new RegExp(PLACEHOLDER.source, 'g');
const ROOT = join(__dirname, '..', '..');
const EXT = /\.(md|astro|ts)$/;

function files(dir: string): string[] {
  const abs = join(ROOT, dir);
  return readdirSync(abs).flatMap((name) => {
    const p = join(abs, name);
    return statSync(p).isDirectory() ? files(relative(ROOT, p)) : EXT.test(name) ? [p] : [];
  });
}

// Legal copy is prose, so any bracketed text that is not a Markdown link [text](url) is an open item.
const ANY_BRACKET = /\[[^\]\n]+\](?!\()/g;

function open(dir: string): string[] {
  const re = dir === 'src/content/legal' ? ANY_BRACKET : GLOBAL;
  return files(dir).flatMap((f) =>
    [...readFileSync(f, 'utf8').matchAll(re)].map((m) => `${relative(ROOT, f)}: ${m[0]}`),
  );
}

test.each(['src/content/legal', 'src/components', 'src/pages', 'src/config'])(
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
