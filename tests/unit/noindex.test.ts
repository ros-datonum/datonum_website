// Every portal page, every back-office page, /sign-in, /unsubscribe and /email-activity is noindex and stays out of the sitemap.
// The source checks run in `npm test`. The dist checks need `npm run build` first and are skipped without it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(__dirname, '..', '..');
const DIST = join(ROOT, 'dist');
const accountPages = readdirSync(join(ROOT, 'src/pages/account')).filter((f) => f.endsWith('.astro'));
const adminPages = readdirSync(join(ROOT, 'src/pages/admin')).filter((f) => f.endsWith('.astro'));
const routes = [
  '/sign-in',
  '/unsubscribe',
  '/email-activity',
  ...accountPages.map((f) => (f === 'index.astro' ? '/account' : `/account/${f.replace('.astro', '')}`)),
  ...adminPages.map((f) => (f === 'index.astro' ? '/admin' : `/admin/${f.replace('.astro', '')}`)),
];

test('the portal and back-office pages use their noindex layouts and sign-in and unsubscribe set noindex', () => {
  expect(accountPages.length).toBeGreaterThan(0);
  for (const f of accountPages) expect(readFileSync(join(ROOT, 'src/pages/account', f), 'utf8'), f).toContain('<Portal');
  expect(readFileSync(join(ROOT, 'src/layouts/Portal.astro'), 'utf8')).toMatch(/<Base[^>]*\bnoindex\b/);
  expect(adminPages.sort()).toEqual(['clients.astro', 'client.astro', 'index.astro', 'scans.astro', 'settings.astro'].sort());
  for (const f of adminPages) expect(readFileSync(join(ROOT, 'src/pages/admin', f), 'utf8'), f).toContain('<Admin');
  expect(readFileSync(join(ROOT, 'src/layouts/Admin.astro'), 'utf8')).toMatch(/<Base[^>]*\bnoindex\b/);
  expect(readFileSync(join(ROOT, 'src/pages/sign-in.astro'), 'utf8')).toMatch(/<Base[^>]*\bnoindex\b/);
  expect(readFileSync(join(ROOT, 'src/pages/unsubscribe.astro'), 'utf8')).toMatch(/<Base[^>]*\bnoindex\b/);
  expect(readFileSync(join(ROOT, 'src/pages/email-activity.astro'), 'utf8')).toMatch(/<Base[^>]*\bnoindex\b/);
});

describe.skipIf(!existsSync(join(DIST, 'sign-in.html')))('built output (run npm run build first)', () => {
  test.each(routes)('%s carries robots noindex', (route) => {
    expect(readFileSync(join(DIST, `${route}.html`), 'utf8')).toMatch(/<meta name="robots" content="noindex"/);
  });

  test('no portal route is in the sitemap', () => {
    const maps = readdirSync(DIST).filter((f) => /^sitemap.*\.xml$/.test(f)).map((f) => readFileSync(join(DIST, f), 'utf8')).join('\n');
    expect(maps).toContain('<loc>');
    for (const r of routes) expect(maps, r).not.toMatch(new RegExp(`<loc>[^<]*${r}</loc>`));
  });
});

// Review M8: both Umami scripts take data-exclude-search from the excludeSearch prop, and the two token pages set it.
test('Umami drops the query string on /unsubscribe and /email-activity', () => {
  const base = readFileSync(join(ROOT, 'src/layouts/Base.astro'), 'utf8');
  expect(base.match(/data-exclude-search=\{excludeSearch \? 'true' : undefined\}/g)).toHaveLength(2);
  for (const f of ['unsubscribe.astro', 'email-activity.astro']) expect(readFileSync(join(ROOT, 'src/pages', f), 'utf8')).toMatch(/<Base[^>]*\bexcludeSearch\b/);
});
