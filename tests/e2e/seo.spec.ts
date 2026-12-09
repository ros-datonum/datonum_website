import { test, expect } from '@playwright/test';

const PAGES = ['/', '/custom', '/insights', '/insights/what-is-ai-workflow-automation', '/terms', '/privacy', '/legal', '/cookies', '/dpa', '/data-terms'];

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

test('the homepage carries the n8n AI cost fix offers in USD', async ({ page }) => {
  await page.goto('/');
  const nodes = await page.locator('script[type="application/ld+json"]').evaluateAll((n) => n.map((x) => JSON.parse(x.textContent ?? '{}')));
  const service = nodes.find((n) => n['@type'] === 'Service');
  expect(service.offers.map((o: { price: number; priceCurrency: string }) => `${o.priceCurrency} ${o.price}`)).toEqual(['USD 199', 'USD 690', 'USD 1690']);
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
  expect(locs).toContain('/insights');
  expect(locs.filter((p) => /^\/(services|packages|case-studies|onboarding|about|contact|approach)/.test(p) || p === '/404')).toEqual([]);
});

test('robots.txt points at the sitemap and llms.txt states the prices', async ({ request }) => {
  expect(await (await request.get('/robots.txt')).text()).toContain('Sitemap: https://datonum.com/sitemap-index.xml');
  const llms = await (await request.get('/llms.txt')).text();
  for (const s of ['$199', '$690', '$1,690', 'n8n']) expect(llms).toContain(s);
  // Insights stay out until they are rewritten for v2 (docs/launch.md).
  expect(llms).not.toContain('/insights/');
});

test('the Worker redirects file sends every removed v1 path home with a 301', async ({ request }) => {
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

test('insights articles link nowhere that no longer exists', async ({ page }) => {
  await page.goto('/insights');
  const articles = await page.locator('main a[href^="/insights/"]').evaluateAll((a) => a.map((x) => x.getAttribute('href')));
  expect(articles.length).toBeGreaterThan(0);
  for (const href of articles) {
    await page.goto(href!);
    const links = await page.locator('.article-prose a[href^="/"]').evaluateAll((a) => a.map((x) => x.getAttribute('href')));
    for (const link of links) expect(link, `${href} links to ${link}`).toMatch(/^\/($|insights\/|downloads\/)/);
  }
});
