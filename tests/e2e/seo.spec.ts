import { test, expect } from '@playwright/test';

// The eight v1 articles moved to docs/insights-v1-drafts/; their URLs 301 to the homepage.
const V1_ARTICLES = ['ai-document-processing', 'ai-knowledge-assistant', 'human-in-the-loop-ai', 'recruitment-job-intake-automation', 'shared-inbox-ai-triage', 'temp-agency-timesheet-automation', 'what-is-ai-workflow-automation', 'what-to-automate-with-ai'];

const PAGES = ['/', '/custom', '/terms', '/privacy', '/legal', '/cookies', '/dpa', '/data-terms'];

for (const path of PAGES) {
  test(`${path} has title, description, canonical, Open Graph and JSON-LD`, async ({ page }) => {
    await page.goto(path);
    const title = await page.title();
    expect(title.length).toBeGreaterThan(10);
    const description = await page.locator('meta[name="description"]').getAttribute('content');
    expect(description?.length ?? 0).toBeGreaterThan(40);
    await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', `https://datonum.com${path === '/' ? '/' : path}`);
    await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', 'https://datonum.com/og.png');
    await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute('content', 'summary_large_image');
    const types = await page.locator('script[type="application/ld+json"]').evaluateAll((nodes) =>
      nodes.map((n) => JSON.parse(n.textContent ?? '{}')['@type']),
    );
    expect(types).toEqual(expect.arrayContaining(['Organization', 'WebSite']));
    await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
    // Umami page counts render only when PUBLIC_UMAMI_SRC is set; the test build leaves it out
    // (it sets the website ID and recorder only, for the consent-gated recorder).
    await expect(page.locator('script[data-website-id]:not([data-category])')).toHaveCount(0);
  });
}

test('the homepage carries the n8n AI cost fix offers in USD, EUR and GBP', async ({ page }) => {
  await page.goto('/');
  const nodes = await page.locator('script[type="application/ld+json"]').evaluateAll((n) => n.map((x) => JSON.parse(x.textContent ?? '{}')));
  const service = nodes.find((n) => n['@type'] === 'Service');
  expect(service.offers.map((o: { price: number; priceCurrency: string }) => `${o.priceCurrency} ${o.price}`)).toEqual([
    'USD 199', 'EUR 179', 'GBP 149', 'USD 690', 'EUR 639', 'GBP 529', 'USD 1690', 'EUR 1549', 'GBP 1299',
  ]);
  expect(service.offers.slice(0, 3).map((o: { name: string }) => o.name)).toEqual(['Size S (USD)', 'Size S (EUR)', 'Size S (GBP)']);
  expect(service.offers[0].description).toContain('Delivery in 5 working days from receipt of the client');
});

test('unknown paths get the noindex 404 page with links home and to the scan', async ({ page }) => {
  const response = await page.goto('/no-such-page');
  expect(response?.status()).toBe(404);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('We couldn’t find that page.');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  await expect(page.locator('main a[href="/"]')).toBeVisible();
  await expect(page.locator('main a[href="/#scan"]')).toBeVisible();
});

test('the sitemap lists only v2 routes and leaves out the 404 page', async ({ request }) => {
  const xml = await (await request.get('/sitemap-0.xml')).text();
  const locs = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => new URL(m[1]).pathname);
  expect(locs).toContain('/');
  expect(locs).toContain('/custom');
  expect(locs.filter((p) => p.startsWith('/insights'))).toEqual([]);
  expect(locs.filter((p) => /^\/(services|packages|case-studies|onboarding|about|contact|approach)/.test(p) || p === '/404')).toEqual([]);
});

test('robots.txt points at the sitemap and llms.txt states the prices', async ({ request }) => {
  expect(await (await request.get('/robots.txt')).text()).toContain('Sitemap: https://datonum.com/sitemap-index.xml');
  const llms = await (await request.get('/llms.txt')).text();
  for (const s of ['$199', '$690', '$1,690', '€179', '€639', '€1,549', '£149', '£529', '£1,299', 'n8n']) expect(llms).toContain(s);
  // Insights stay out until they are rewritten for v2 (docs/launch.md).
  expect(llms).not.toContain('/insights/');
  // The file is not uploaded during the free scan only; a copy without keys is saved after sign-in.
  expect(llms).toContain('the file is not uploaded during the free scan');
});

test('the redirects file lists every removed v1 path home with a 301', async ({ request }) => {
  const rules = (await (await request.get('/_redirects')).text())
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split(/\s+/));
  const from = rules.map((r) => r[0]);
  for (const p of ['/about', '/approach', '/ai-vs-automation', '/what-we-automate', '/contact', '/case-studies', '/case-studies/*', '/services', '/services/*', '/packages', '/packages/*', '/onboarding/*', '/service-terms']) {
    expect(from).toContain(p);
  }
  expect(rules.every((r) => r[1] === '/' && r[2] === '301')).toBe(true);
});

test('with no articles, /insights is noindexed, has no canonical and stays out of the sitemap', async ({ page, request }) => {
  await page.goto('/insights');
  await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', 'noindex');
  await expect(page.locator('link[rel="canonical"]')).toHaveCount(0);
  await expect(page.locator('main a[href^="/insights/"]')).toHaveCount(0);
  const sitemap = await (await request.get('/sitemap-0.xml')).text();
  expect(sitemap).not.toContain('/insights');
});

test('the unpublished v1 articles redirect home', async ({ request }) => {
  const rules = (await (await request.get('/_redirects')).text()).split('\n').map((l) => l.split(/\s+/));
  const insights = rules.filter((r) => r[0].startsWith('/insights/'));
  expect(insights.map((r) => r[0]).sort()).toEqual(V1_ARTICLES.map((s) => `/insights/${s}`).sort());
  expect(insights.every((r) => r[1] === '/' && r[2] === '301')).toBe(true);
});

// Batch 4, item 7: one icon everywhere, the app tile; versioned links so a cached v1 "D" icon is fetched again, and the bare
// /favicon.ico still answers (crawlers ask for it).
test('the favicons are the app tile, linked with ?v=2; /favicon.ico answers at the bare path too', async ({ page, request }) => {
  await page.goto('/');
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute('href', '/favicon.svg?v=2');
  await expect(page.locator('link[rel="icon"]:not([type])')).toHaveAttribute('href', '/favicon.ico?v=2');
  await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute('href', '/apple-touch-icon.png?v=2');
  const svg = await (await request.get('/favicon.svg?v=2')).text();
  expect(svg).toContain('<rect width="64" height="64" rx="14" fill="#0A2540">');
  for (const path of ['/favicon.ico', '/favicon.ico?v=2']) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(200);
    const b = await res.body();
    // An ICO with three images: 16, 32 and 48 px.
    expect([b.readUInt16LE(2), b.readUInt16LE(4)]).toEqual([1, 3]);
    expect([b[6], b[22], b[38]]).toEqual([16, 32, 48]);
  }
  const apple = await (await request.get('/apple-touch-icon.png?v=2')).body();
  expect(apple.readUInt32BE(16)).toBe(180);
});

// Review M8: the user id and signed token in the /unsubscribe and /email-activity links never reach Umami. The e2e build renders
// the consent-gated session recorder (PUBLIC_UMAMI_SRC is unset there); the page-count script uses the same attribute
// (tests/unit/noindex.test.ts checks the source).
test('the token pages tell Umami to drop the query string; other pages keep it', async ({ page }) => {
  for (const path of [`/unsubscribe?u=abc&t=${'0'.repeat(64)}`, `/email-activity?u=abc&t=${'0'.repeat(64)}`]) {
    await page.goto(path);
    await expect(page.locator('script[data-tracker="umami-recorder"]')).toHaveAttribute('data-exclude-search', 'true');
  }
  await page.goto('/');
  await expect(page.locator('script[data-tracker="umami-recorder"]')).not.toHaveAttribute('data-exclude-search', /.*/);
});
