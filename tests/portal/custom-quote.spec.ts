import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs } from '@playwright/test';

// Plan 3, Task 13 against the Node API bundle and the stubs: a custom quote created by the admin appears on an open Orders page from
// the `quotes` event (no reload), reads "Quote · valid until {date}" with one primary action, "Accept and pay"; accepting needs
// billing details, then makes the order at the quote's price and goes to the (stub) Stripe page. The admin acts through the admin API.
let counter = 0;
// Its own admin address (the third in ADMIN_EMAILS, scripts/e2e-api.mjs): sign-in codes are rate limited per address, so no two
// spec files share one (delivery.spec uses admin@, claim.spec claims-admin@).
const ADMIN = 'quotes-admin@acme-e2e.io';
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
const STRIPE_PAGE = /\/stripe\/pay\/cs_test_/;

async function signIn(page: Page, email: string): Promise<void> {
  counter += 1;
  const ip = `198.55.${counter % 250}.${(counter * 13) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

let adminCtx: Promise<APIRequestContext> | null = null;
function adminSession(playwright: PlaywrightWorkerArgs['playwright']) {
  adminCtx ??= (async () => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const ip = '198.56.1.1';
    expect((await ctx.post('/api/auth/code', { headers: { 'cf-connecting-ip': ip }, data: { email: ADMIN, purpose: 'sign-in' } })).status()).toBe(202);
    const { code } = await (await ctx.get(`/api/test/last-code?email=${encodeURIComponent(ADMIN)}`)).json();
    expect((await ctx.post('/api/auth/verify', { headers: { 'cf-connecting-ip': ip }, data: { email: ADMIN, code } })).status()).toBe(200);
    return ctx;
  })();
  return adminCtx;
}
test.afterAll(async () => {
  await (await adminCtx)?.dispose().catch(() => undefined);
  adminCtx = null;
});

const validUntil = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

test('a new quote appears from the event, then Accept and pay: billing first, then the order at the quote\'s price and the Stripe page', async ({ page, playwright }) => {
  const email = `quote${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  await page.goto('/account/orders');
  await expect(page.getByText('No orders yet')).toBeVisible();

  // The admin creates the quote while the page is open: the row appears without a reload.
  const adm = await adminSession(playwright);
  const made = await adm.post('/api/admin/quotes', {
    data: { email, title: 'Support stack, 14 workflows', workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, validUntil: validUntil(14) },
  });
  expect(made.status()).toBe(201);
  const { quoteId } = (await made.json()) as { quoteId: string };
  const row = page.locator(`#quote-${quoteId}`);
  await expect(row).toBeVisible();
  await expect(row).toContainText(/Quote · valid until \d{1,2} \w{3} \d{4}/);
  await expect(row).toContainText('Support stack, 14 workflows');
  await expect(row).toContainText('14 workflows, 61 AI nodes');
  await expect(row).toContainText('$4,500');
  await expect(page.getByText('No orders yet')).toBeHidden();
  const accept = row.getByRole('button', { name: 'Accept and pay' });
  await expect(accept).toHaveClass(/bp/); // the page's one primary button

  // No billing details yet: the message says so and links to them. Nothing was created.
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/')) sent.push(`${new URL(r.url()).pathname} ${r.postData() ?? ''}`); });
  // The button waits for the terms box (plan 3b); a business has no consent box. The tips-and-offers opt-out (plan 4) starts
  // unticked and the button does not wait for it.
  await expect(accept).toHaveAttribute('aria-disabled', 'true');
  await expect(row.getByRole('checkbox')).toHaveCount(2);
  await expect(row.getByRole('checkbox', { name: "Don't email me tips and offers." })).not.toBeChecked();
  await row.getByRole('checkbox', { name: /I agree to the Terms and the Data Processing Agreement/ }).check();
  await expect(accept).toHaveAttribute('aria-disabled', 'false');
  await accept.focus();
  await page.keyboard.press('Enter');
  await expect(row.getByRole('alert')).toContainText('Add your billing details first');
  await expect(row.getByRole('link', { name: 'Add billing details' })).toHaveAttribute('href', '/account/billing');
  await expect(accept).toBeFocused();

  const hdr = { Origin: new URL(page.url()).origin };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  await accept.click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  // F-r2: each accept carries the build's Terms version (no terms-changing Save in this run).
  expect(sent.filter((s) => s.startsWith(`/api/quotes/${quoteId}/accept`))).toEqual([`/api/quotes/${quoteId}/accept {"acceptTerms":true,"termsVersion":0}`, `/api/quotes/${quoteId}/accept {"acceptTerms":true,"termsVersion":0}`]);

  // Back on the page: the order is there, priced at the quote, and the quote row is gone.
  await page.goto('/account/orders');
  await expect(page.locator('[data-order]')).toHaveCount(1);
  await expect(page.locator('[data-order]')).toContainText('Support stack, 14 workflows · $4,500');
  await expect(page.locator('[data-order]')).not.toContainText('Size custom');
  await expect(page.locator(`#quote-${quoteId}`)).toHaveCount(0);
});

test('final fix 9: a link to #quote-{id} scrolls to that quote; the payment page failing after Accept leaves the note on the new order', async ({ page, playwright }) => {
  const email = `quote${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: new URL(page.url()).origin };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const adm = await adminSession(playwright);
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const made = await adm.post('/api/admin/quotes', {
      data: { email, title: `Custom fix ${i + 1}`, workflows: 3, aiNodes: 9, amountMinor: 120000 + i, currency: 'USD', deliveryDays: 10, validUntil: validUntil(14) },
    });
    expect(made.status()).toBe(201);
    ids.push(((await made.json()) as { quoteId: string }).quoteId);
  }
  await page.setViewportSize({ width: 800, height: 500 });
  // The row furthest down the list (the cards are drawn after the page loads, so the browser's own jump can't reach it).
  await page.goto('/account/orders');
  await expect(page.locator('[data-quote]')).toHaveCount(6);
  const lastId = (await page.locator('[data-quote]').last().getAttribute('data-quote'))!;
  await page.goto('/account');
  await page.goto(`/account/orders#quote-${lastId}`);
  const row = page.locator(`#quote-${lastId}`);
  await expect(row).toBeInViewport();

  await page.route('**/api/orders/*/checkout', (route) => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'stripe_unavailable' }) }));
  await row.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await row.getByRole('button', { name: 'Accept and pay' }).click();
  // The quote became an order: its row goes, and the note is on the order's card.
  await expect(page.locator('[data-order]')).toHaveCount(1);
  await expect(row).toHaveCount(0);
  await expect(page.locator('[data-order]').getByRole('alert')).toHaveText('We couldn’t start the payment. Try again in a minute.');
});

test('the Terms changed since the page was built (409 terms_changed): the quote row says to reload and stays', async ({ page, playwright }) => {
  const email = `quote${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: new URL(page.url()).origin };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const adm = await adminSession(playwright);
  const made = await adm.post('/api/admin/quotes', {
    data: { email, title: 'Terms check', workflows: 3, aiNodes: 9, amountMinor: 120000, currency: 'USD', deliveryDays: 10, validUntil: validUntil(14) },
  });
  const { quoteId } = (await made.json()) as { quoteId: string };
  // The server's answer when a Save changed the Terms after this build (worker tests cover the server side).
  await page.route(`**/api/quotes/${quoteId}/accept`, (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'terms_changed' }) }));
  await page.goto('/account/orders');
  const row = page.locator(`#quote-${quoteId}`);
  await row.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await row.getByRole('button', { name: 'Accept and pay' }).click();
  await expect(row.getByRole('alert')).toHaveText('Our terms changed a moment ago. Reload the page to see them, then place your order again.');
  await expect(page).not.toHaveURL(STRIPE_PAGE);
  await expect(page.locator('[data-order]')).toHaveCount(0);
});
