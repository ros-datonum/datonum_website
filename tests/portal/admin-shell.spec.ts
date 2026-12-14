import { expect, test, type Page, type Request } from '@playwright/test';

// Plan 4, Task 7 against the Node API bundle: the back-office shell. A non-admin sees "Page not found" in place and makes no
// /api/admin request and opens no stream; a signed-out visitor goes to sign-in and back to /admin; an admin sees the four nav items
// with counts, one stream and a count that follows a stream event without reload. ADMIN_EMAILS (scripts/e2e-api.mjs) lists
// shell-admin@acme-e2e.io for this file only (the code request is rate-limited per address).
const ADMIN = 'shell-admin@acme-e2e.io';
let counter = 0;

const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

/** Signs `email` in through the sign-in page that opened on its own (the visitor was sent there), landing on `back`. */
async function completeSignIn(page: Page, email: string, back: RegExp): Promise<void> {
  counter += 1;
  const ip = `198.55.${counter % 250}.${(counter * 7) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(back);
}

function watch(page: Page) {
  const seen: Request[] = [];
  const errors: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return { seen, errors, paths: () => seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`) };
}
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

// Light and dark, desktop and 390 px. One sign-in serves all four (the code request waits 30 s per address).
const variants = [
  { name: 'light-desktop', theme: 'light', viewport: { width: 1280, height: 800 } },
  { name: 'dark-desktop', theme: 'dark', viewport: { width: 1280, height: 800 } },
  { name: 'light-390px', theme: 'light', viewport: { width: 390, height: 844 } },
  { name: 'dark-390px', theme: 'dark', viewport: { width: 390, height: 844 } },
] as const;

async function applyVariant(page: Page, v: (typeof variants)[number], path: string): Promise<void> {
  await page.setViewportSize(v.viewport);
  await page.evaluate((t) => localStorage.setItem('theme', t), v.theme);
  await page.goto(path);
  await expect(page.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
}

test('a signed-in account that is not an admin sees "Page not found" and nothing is requested from /api/admin', async ({ page }) => {
  const email = `shell${++counter}-${Date.now()}@acme.io`;
  await page.goto('/sign-in');
  await completeSignIn(page, email, /\/account$/);
  const w = watch(page);
  for (const path of ['/admin', '/admin/scans', '/admin/clients', '/admin/client?id=x', '/admin/settings']) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' }), path).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Back office' }), path).toBeHidden();
    await expect(page.getByText('Datonum back-office'), path).toBeHidden();
  }
  await page.waitForTimeout(500);
  expect(w.paths().filter((p) => p.includes('/api/admin')), 'no admin request').toEqual([]);
  expect(w.paths().filter((p) => p === 'GET /api/stream'), 'no stream').toEqual([]);
  expect(w.paths().every((p) => p === 'GET /api/auth/me'), `only the session check: ${w.paths()}`).toBe(true);
  // The API itself also answers 404 to this account.
  expect((await page.request.get('/api/admin/counts')).status()).toBe(404);

  for (const v of variants) {
    await applyVariant(page, v, '/admin');
    await expect(page.getByRole('heading', { level: 1, name: 'Page not found' })).toBeVisible();
    expect(await noSideways(page), v.name).toBe(true);
    await page.screenshot({ path: `test-results/admin-not-found-${v.name}.png` });
  }
  expect(w.errors).toEqual([]);
});

test('an admin: sign-in round trip, four nav items with counts, one stream, the count follows a new account, both themes', async ({ page, playwright }) => {
  await page.goto('/admin');
  await expect(page).toHaveURL(/\/sign-in\?return=%2Fadmin$/);
  await completeSignIn(page, ADMIN, /\/admin$/);
  const w = watch(page);
  const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
  await page.goto('/admin');
  expect((await stream).status()).toBe(200);
  await expect(page.getByRole('heading', { level: 1, name: 'Orders' })).toBeVisible();
  const nav = page.getByRole('navigation', { name: 'Back office' });
  await expect(nav.getByRole('link')).toHaveText([/Orders/, /Scans and leads/, /Clients/, /Settings/]);
  await expect(nav.getByRole('link', { name: /^Orders/ })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByText('Datonum back-office')).toBeVisible();
  await expect(page.getByText(ADMIN, { exact: true })).toBeVisible();
  const badge = nav.getByRole('link', { name: /^Clients/ }).locator('[data-count]');
  await expect(badge).toBeVisible();
  const before = Number(await badge.textContent());
  expect(before).toBeGreaterThanOrEqual(1);
  expect(w.paths().filter((p) => p === 'GET /api/admin/counts')).toHaveLength(1);
  expect(w.paths().filter((p) => p === 'GET /api/stream')).toHaveLength(1);
  await page.evaluate(() => ((window as unknown as { __doc: boolean }).__doc = true));

  // A new account is made in another context: the admin event moves the count with one more request, in the same document.
  const base = new URL(page.url()).origin;
  const other = await playwright.request.newContext({ baseURL: base, extraHTTPHeaders: { Origin: base } });
  const email = `newclient${++counter}-${Date.now()}@acme.io`;
  const ip = `198.56.${counter % 250}.9`;
  expect((await other.post('/api/auth/code', { headers: { 'cf-connecting-ip': ip }, data: { email, purpose: 'sign-in' } })).status()).toBe(202);
  const { code } = await (await other.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  expect((await other.post('/api/auth/verify', { headers: { 'cf-connecting-ip': ip }, data: { email, code } })).status()).toBe(200);
  await other.dispose();
  await expect(badge).toHaveText(String(before + 1));
  expect(await page.evaluate(() => (window as unknown as { __doc?: boolean }).__doc)).toBe(true);
  expect(w.paths().filter((p) => p === 'GET /api/admin/counts')).toHaveLength(2);

  for (const v of variants) {
    await applyVariant(page, v, '/admin');
    await expect(nav.getByRole('link', { name: /^Settings/ })).toBeVisible();
    expect(await noSideways(page), v.name).toBe(true);
    if (v.viewport.width < 860) {
      // Top bar: the navigation sits above the content, not beside it.
      const navBox = (await nav.boundingBox())!;
      const mainBox = (await page.locator('#main').boundingBox())!;
      expect(navBox.y + navBox.height, v.name).toBeLessThanOrEqual(mainBox.y + 1);
    } else {
      expect(Math.round((await page.locator('.ad-side').boundingBox())!.width), v.name).toBe(256);
    }
    await page.screenshot({ path: `test-results/admin-shell-${v.name}.png` });
    for (const link of ['Scans and leads', 'Clients', 'Settings']) {
      await nav.getByRole('link', { name: new RegExp(`^${link}`) }).click();
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(link);
      expect(await noSideways(page), `${v.name} ${link}`).toBe(true);
    }
  }
  expect(w.errors).toEqual([]);
  await page.getByRole('button', { name: 'Sign out' }).first().click();
  await expect(page).toHaveURL(/\/$/);
});
