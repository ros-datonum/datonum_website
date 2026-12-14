import { createHmac } from 'node:crypto';
import { expect, test, type Page, type BrowserContext, type Request } from '@playwright/test';

// Plan 4, Task 10 against the Node API bundle: the back office's Scans and leads page (board Backoffice, "scans"). An anonymous
// scan shows as "No email yet"; a visitor who ticks the consent box and confirms the code shows consented with an Email button,
// live; one who did not shows "No consent"; after /unsubscribe the Email button is gone and "Unsubscribed" shows, without reload
// (PF4-3). An idle page sends nothing but the stream; both themes and 390 px. ADMIN_EMAILS (scripts/e2e-api.mjs) lists
// scans-admin@acme-e2e.io for this file only.
const ADMIN = 'scans-admin@acme-e2e.io';
const PEPPER = 'e2e-pepper';
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
const BOX = 'Email me tips and offers about my workflows. You can unsubscribe at any time.';
let counter = 0;
test.describe.configure({ mode: 'serial' });

let adminCtx: BrowserContext;
let admin: Page;
const rowFor = (email: string) => admin.getByTestId('scan-row').filter({ hasText: email });
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await admin.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': '198.62.1.1' } }));
  await admin.goto('/sign-in');
  await admin.getByLabel('Work email').fill(ADMIN);
  await admin.getByRole('button', { name: 'Email me a code' }).click();
  await expect(admin.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await admin.request.get(`/api/test/last-code?email=${encodeURIComponent(ADMIN)}`)).json();
  for (let i = 0; i < 6; i++) await admin.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(admin).toHaveURL(/\/account$/);
});
test.afterAll(async () => {
  await adminCtx?.close();
});

/** A visitor scans on the home page, asks for the report with `email` (box ticked or not) and confirms the code. */
async function visitorScans(page: Page, tick: boolean) {
  counter += 1;
  const email = `scanlead${counter}-${Date.now()}@acme.io`;
  const ip = `198.62.${counter + 10}.${(counter * 7) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill(email);
  if (tick) await page.getByLabel(BOX).check();
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  return email;
}

test('the page lists scans; an idle page sends nothing but the stream; the intro line is the board\'s', async () => {
  const seen: string[] = [];
  admin.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) seen.push(`${r.method()} ${u.pathname}`);
  });
  await admin.goto('/admin/scans');
  await expect(admin.getByText('Every free scan. A scan stays anonymous until the visitor leaves an email. Until then the file stays in their browser.')).toBeVisible();
  await admin.waitForLoadState('networkidle');
  expect(seen.filter((p) => p === 'GET /api/admin/scans')).toHaveLength(1);
  const n = seen.length;
  await admin.waitForTimeout(1_500);
  expect(seen.slice(n)).toEqual([]);
});

test('an anonymous scan appears without reload as "No email yet", with no email and no action', async ({ browser }) => {
  await admin.goto('/admin/scans');
  const before = await admin.locator('tr[data-kind="anonymous"]').count();
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  await page.goto('/');
  const sent = page.waitForResponse((r) => r.url().endsWith('/api/scans/anonymous'));
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  expect((await sent).status()).toBe(204);
  await expect.poll(() => admin.locator('tr[data-kind="anonymous"]').count()).toBeGreaterThan(before);
  const anon = admin.locator('tr[data-kind="anonymous"]').first();
  await expect(anon).toContainText('No email yet');
  await expect(anon.getByRole('button')).toHaveCount(0);
  await visitor.close();
});

test('a consenting visitor shows an Email button live; a visitor without the box shows "No consent"; unsubscribe removes the button', async ({ browser }) => {
  await admin.goto('/admin/scans');
  await expect(admin.getByTestId('scans-list')).toBeVisible();
  const fired = admin.evaluate(() => new Promise<{ userId: string; email: string }>((res) => window.addEventListener('datonum:admin-email', (e) => res((e as CustomEvent).detail), { once: true })));

  const a = await browser.newContext();
  const pa = await a.newPage();
  const emailA = await visitorScans(pa, true);
  const rowA = rowFor(emailA);
  await expect(rowA).toBeVisible();
  await expect(rowA.getByRole('button', { name: `Email ${emailA}` })).toBeVisible();
  await expect(rowA.getByRole('link', { name: emailA })).toHaveAttribute('href', /^\/admin\/client\?id=/);
  await expect(rowA).toContainText('Not ordered · 0 days');

  const b = await browser.newContext();
  const pb = await b.newPage();
  const emailB = await visitorScans(pb, false);
  await expect(rowFor(emailB)).toContainText('No consent');
  await expect(rowFor(emailB).getByRole('button')).toHaveCount(0);

  // The button's hook: a CustomEvent on window and a data attribute (Task 12's dialog).
  await rowA.getByRole('button', { name: `Email ${emailA}` }).click();
  expect(await fired).toMatchObject({ email: emailA });
  expect(await rowA.getByRole('button').getAttribute('data-email-lead')).toBe((await fired).userId);

  // The visitor unsubscribes from the link in a marketing email: the button goes, no reload on the admin page.
  const loadedAt = await admin.evaluate(() => performance.timeOrigin);
  const { id } = (await (await pa.request.get('/api/me')).json()) as { id: string };
  const link = `/unsubscribe?u=${id}&t=${createHmac('sha256', PEPPER).update(`unsubscribe:${id}`).digest('hex')}`;
  await pa.goto(link);
  await pa.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(pa.getByText("You're unsubscribed.", { exact: false })).toBeVisible();
  await expect(rowA.getByRole('button')).toHaveCount(0);
  await expect(rowA).toContainText('Unsubscribed');
  expect(await admin.evaluate(() => performance.timeOrigin)).toBe(loadedAt);
  await a.close();
  await b.close();
});

test('the list reloads on scan and client events only: a settings save leaves it alone, a new scan reloads it', async ({ browser }) => {
  await admin.goto('/admin/scans');
  await admin.waitForLoadState('networkidle');
  const seen: string[] = [];
  const track = (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/admin/')) seen.push(`${r.method()} ${u.pathname}`);
  };
  admin.on('request', track);
  // A Save with the live values: an admin `settings` event. The shell reloads its counts on it; the list does not.
  const { settings } = (await (await admin.request.get('/api/admin/settings')).json()) as { settings: Record<string, unknown> & { version: number } };
  const { version, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...input } = settings;
  const counts = admin.waitForRequest((r) => new URL(r.url()).pathname === '/api/admin/counts');
  expect((await admin.request.put('/api/admin/settings', { headers: { Origin: new URL(admin.url()).origin }, data: { ...input, baseVersion: version } })).status()).toBe(200);
  await counts;
  await admin.waitForTimeout(1_000);
  expect(seen.filter((p) => p === 'GET /api/admin/scans')).toEqual([]);
  // An anonymous scan: an admin `scan` event, and the list reads again.
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  const reread = admin.waitForRequest((r) => new URL(r.url()).pathname === '/api/admin/scans');
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await reread;
  admin.off('request', track);
  await visitor.close();
});

test('both themes and 390 px: no sideways scroll, no errors', async () => {
  const errors: string[] = [];
  admin.on('pageerror', (e) => errors.push(e.message));
  for (const v of [
    { name: 'light-desktop', theme: 'light', viewport: { width: 1440, height: 1000 } },
    { name: 'dark-desktop', theme: 'dark', viewport: { width: 1440, height: 1000 } },
    { name: 'light-390px', theme: 'light', viewport: { width: 390, height: 844 } },
    { name: 'dark-390px', theme: 'dark', viewport: { width: 390, height: 844 } },
  ] as const) {
    await admin.setViewportSize(v.viewport);
    await admin.evaluate((t) => localStorage.setItem('theme', t), v.theme);
    await admin.goto('/admin/scans');
    await expect(admin.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
    await expect(admin.getByTestId('scan-row').first()).toBeVisible();
    for (const h of ['Email', 'Workflows', 'Hotspots', 'Order']) await expect(admin.getByRole('columnheader', { name: h })).toBeAttached();
    expect(await noSideways(admin), v.name).toBe(true);
    await admin.screenshot({ path: `test-results/admin-scans-${v.name}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});
