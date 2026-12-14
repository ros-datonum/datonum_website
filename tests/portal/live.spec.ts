import { expect, test, type Page, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Live updates (plan 3, Task 3) against the Node API bundle: the portal pages hold one SSE stream and make no request on a
// timer; a change made elsewhere arrives as an event. (The orders-page and n8n-page assertions are in Tasks 8 and 15, P20.)
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `live${counter}-${Date.now()}@acme.io`, ip: `198.18.1.${(counter % 250) + 1}` };
};
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

/** A fresh account, signed in on `page` (code flow), landing on /account. */
async function signedIn(page: Page, as?: string): Promise<void> {
  const { email: fresh, ip } = unique();
  const email = as ?? fresh;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

const body = async (fixture: string) => ({ items: [{ fileName: fixture, workflow: JSON.parse(await readFile(`tests/fixtures/${fixture}`, 'utf8')) }], source: 'upload' });

/** Every request to /api/ the page makes, in order. */
function apiRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
}
const paths = (rs: Request[]) => rs.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);

test('portal makes no idle requests: after load and 10 minutes, only the one open stream', async ({ page }) => {
  await page.clock.install();
  await signedIn(page);
  const origin = new URL(page.url()).origin;
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin }, data: await body('ai-with-secrets.json') });
  expect(res.status()).toBe(200);
  const id = ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;

  const pages: [string, (p: Page) => Promise<void>][] = [
    ['/account', (p) => expect(p.locator('tr[data-row]')).toHaveCount(1)],
    ['/account/orders', (p) => expect(p.getByRole('heading', { level: 1 })).toBeVisible()],
    ['/account/billing', (p) => expect(p.getByRole('heading', { level: 1 })).toBeVisible()],
    [`/account/report?id=${id}`, (p) => expect(p.getByTestId('fix-card')).toBeVisible()],
  ];
  for (const [path, ready] of pages) {
    const seen = apiRequests(page);
    const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
    await page.goto(path);
    expect((await stream).status()).toBe(200);
    await ready(page);
    await page.waitForTimeout(1_000); // stragglers of the page load (currency, the report_opened event)
    const loaded = seen.length;
    await page.clock.fastForward('10:00');
    await page.waitForTimeout(1_500);
    expect(paths(seen.slice(loaded)), `${path}: requests after load`).toEqual([]);
    expect(paths(seen).filter((p) => p === 'GET /api/stream'), `${path}: one stream`).toHaveLength(1);
  }
});

// ADMIN_EMAILS (scripts/e2e-api.mjs) lists live-admin@acme-e2e.io for this file only.
test('back-office pages make no idle requests: after load and 10 minutes, only the open stream', async ({ page }) => {
  await page.clock.install();
  await signedIn(page, 'live-admin@acme-e2e.io');
  const pages = ['/admin', '/admin/scans', '/admin/clients', '/admin/settings'];
  for (const path of pages) {
    const seen = apiRequests(page);
    const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
    await page.goto(path);
    expect((await stream).status()).toBe(200);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Back office' })).toBeVisible();
    await expect.poll(() => paths(seen).includes('GET /api/admin/counts')).toBe(true);
    await page.waitForTimeout(1_000);
    const loaded = seen.length;
    await page.clock.fastForward('10:00');
    await page.waitForTimeout(1_500);
    expect(paths(seen.slice(loaded)), `${path}: requests after load`).toEqual([]);
    expect(paths(seen).filter((p) => p === 'GET /api/stream'), `${path}: one stream`).toHaveLength(1);
    expect(paths(seen).filter((p) => p === 'GET /api/admin/counts'), `${path}: counts once`).toHaveLength(1);
  }
});

test('a workflow saved from a second request context appears on the open /account page without reload', async ({ page, playwright }) => {
  await signedIn(page);
  const origin = new URL(page.url()).origin;
  const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
  const onLoad = apiRequests(page);
  await page.goto('/account');
  await stream;
  await expect(page.getByRole('heading', { name: 'No workflows yet' })).toBeVisible();
  // The list loads only once the stream is open (its first hello): nothing between the two can be missed.
  const order = paths(onLoad);
  expect(order.indexOf('GET /api/stream')).toBeGreaterThan(-1);
  expect(order.indexOf('GET /api/workflows')).toBeGreaterThan(order.indexOf('GET /api/stream'));
  expect(order.filter((p) => p === 'GET /api/workflows')).toHaveLength(1);
  await page.evaluate(() => ((window as unknown as { __sameDocument: boolean }).__sameDocument = true));
  const seen = apiRequests(page);

  const other = await playwright.request.newContext({ baseURL: origin, storageState: await page.context().storageState(), extraHTTPHeaders: { Origin: origin } });
  const res = await other.post('/api/workflows', { data: await body('ai-with-secrets.json') });
  expect(res.status()).toBe(200);
  await other.dispose();

  await expect(page.locator('tr[data-row]', { hasText: 'ai-with-secrets.json' })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __sameDocument?: boolean }).__sameDocument)).toBe(true);
  // One refetch of the list for the event, nothing else.
  expect(paths(seen)).toEqual(['GET /api/workflows']);
});

test('the report page loads once, on the stream’s first signal, and so shows a change made before the subscription', async ({ page }) => {
  await signedIn(page);
  const origin = new URL(page.url()).origin;
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin }, data: await body('demo-1-before.json') });
  const id = ((await res.json()) as { saved: { id: string }[] }).saved[0]!.id;
  // Hold the stream request; meanwhile the workflow changes (no event: PATCH publishes none). A page that loaded before
  // subscribing would show the old numbers until the next event.
  let held = false;
  await page.route('**/api/stream', async (route) => {
    if (!held) {
      held = true;
      const patch = await page.request.patch(`/api/workflows/${id}`, { headers: { Origin: origin }, data: { runsPerMonth: 43200 } });
      expect(patch.status()).toBe(200);
    }
    await route.continue();
  });
  const seen = apiRequests(page);
  await page.goto(`/account/report?id=${id}`);
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect(page.getByLabel('Runs per month')).toHaveValue('43,200');
  await page.waitForTimeout(500);
  const order = paths(seen);
  const detail = `GET /api/workflows/${id}`;
  expect(order.filter((p) => p === detail)).toHaveLength(1);
  expect(order.indexOf(detail)).toBeGreaterThan(order.indexOf('GET /api/stream'));
});
