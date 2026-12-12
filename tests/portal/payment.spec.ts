import { expect, test, type Page, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// The return from Stripe (board Portal-Payment) against the Node API bundle and the Stripe stub (tests/portal/stubs.mjs):
// the order dialog → POST /api/orders/:id/checkout → the stub's checkout page → back to /account/orders. The return page
// makes one confirm-payment call and one order read, never polls, and waits for the stream when Stripe has not confirmed.
let counter = 0;
let lastEmail = '';
async function signedIn(page: Page): Promise<string> {
  counter += 1;
  const email = `pay${counter}-${Date.now()}@acme.io`;
  lastEmail = email;
  const ip = `198.21.${counter % 250}.${(counter * 7) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
  return email;
}

const origin = (page: Page) => new URL(page.url()).origin;

async function setup(page: Page, workflows = 2): Promise<string[]> {
  await signedIn(page);
  const res = await page.request.put('/api/billing', {
    headers: { Origin: origin(page) },
    data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' },
  });
  expect(res.status()).toBe(200);
  const ids: string[] = [];
  const fixtures = ['demo-1-before.json', 'demo-2-before.json'];
  for (let i = 0; i < workflows; i++) {
    const workflow = JSON.parse(await readFile(`tests/fixtures/${fixtures[i % 2]}`, 'utf8'));
    workflow.id = `wf-pay-${i}`;
    const saved = await page.request.post('/api/workflows', { headers: { Origin: origin(page) }, data: { items: [{ fileName: `flow-${i}.json`, workflow }], source: 'upload' } });
    expect(saved.status()).toBe(200);
    ids.push(((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id);
  }
  return ids;
}

/** An order and its Checkout Session, made through the API (as the dialog would). */
async function orderWithSession(page: Page, ids: string[]): Promise<{ orderId: string; sessionId: string; stub: string }> {
  const made = await page.request.post('/api/orders', { headers: { Origin: origin(page) }, data: { workflowIds: ids, currency: 'USD', acceptTerms: true } });
  expect(made.status()).toBe(201);
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: { Origin: origin(page) }, data: {} });
  expect(co.status()).toBe(200);
  const { url } = (await co.json()) as { url: string };
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(url)!;
  return { orderId, sessionId: m[2]!, stub: m[1]! };
}

/** Every /api/ request the page sends (the stream included), with its path. */
function apiLog(page: Page): { method: string; path: string }[] {
  const seen: { method: string; path: string }[] = [];
  page.on('request', (r: Request) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) seen.push({ method: r.method(), path: u.pathname });
  });
  return seen;
}

const STRIPE_PAGE = /\/stripe\/pay\/cs_test_/;
const banner = (page: Page) => page.locator('payment-return section');

test('pay through the stub: "Payment received" from one confirm call and one order read; the query string is removed', async ({ page }) => {
  await setup(page);
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select flow-0.json' }).check();
  await page.getByRole('checkbox', { name: 'Select flow-1.json' }).check();
  await page.getByRole('button', { name: 'Order 2 fixes · $1,380' }).click();
  const dialog = page.getByRole('dialog', { name: 'Order 2 fixes' });
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  // No spend stated, so no line carries the guarantee: no spend-proof step (QA28), straight to Stripe.
  await expect(page).toHaveURL(STRIPE_PAGE);
  await expect(page.locator('[data-amount]')).toHaveText('138000 usd');

  const seen = apiLog(page);
  await page.getByRole('link', { name: 'Pay' }).click();
  await expect(banner(page).getByRole('heading', { name: 'Payment received' })).toBeVisible();
  const orderId = /\/api\/orders\/([^/]+)/.exec(seen.find((s) => s.path.endsWith('/confirm-payment'))!.path)![1]!;
  const number = (await (await page.request.get(`/api/orders/${orderId}`)).json()).number as number;
  await expect(banner(page)).toContainText(`Order #${number} · 2 fixes · $1,380. The receipt is on its way to ap@acme.example.`);
  await expect(banner(page).getByText('One thing we need from you')).toBeVisible();
  await expect(banner(page).getByText('Send 10–20 past inputs for each workflow. The work starts when they arrive, and delivery takes 10 working days from then.')).toBeVisible();
  await expect(banner(page).getByRole('link', { name: 'Send past inputs' })).toBeVisible();
  await expect(banner(page).getByRole('link', { name: 'See the order' })).toHaveAttribute('href', `#order-${orderId}`);
  await expect(banner(page).locator('.bp')).toHaveCount(1);
  await expect(page.getByText('No orders yet')).toBeHidden();
  await expect(page).toHaveURL(/\/account\/orders$/);

  // Let any repeat show itself: exactly one confirm and one read of the order for the banner; the orders list (Task 8) loads
  // once and reads this order once more for its status event (the invoice event needs no request); nothing else.
  await page.waitForTimeout(1500);
  const orders = seen.filter((s) => s.path.startsWith('/api/orders'));
  expect(orders.map((o) => `${o.method} ${o.path}`).sort()).toEqual(['GET /api/orders', `GET /api/orders/${orderId}`, `GET /api/orders/${orderId}`, `POST /api/orders/${orderId}/confirm-payment`]);
  const status = (await (await page.request.get(`/api/orders/${orderId}`)).json()).status;
  expect(status).toBe('data_requested');
});

test('pending: "We’re confirming your payment" until the stream says the order moved; no polling, one confirm, one order read', async ({ page, playwright }) => {
  const ids = await setup(page, 1);
  const { orderId, sessionId, stub } = await orderWithSession(page, ids);
  const seen = apiLog(page);
  // Back from Stripe before the payment is confirmed (the session is still open and unpaid).
  await page.goto(`/account/orders?paid=${orderId}&session_id=${sessionId}`);
  await expect(banner(page).getByRole('heading', { name: 'We’re confirming your payment' })).toBeVisible();
  await expect(banner(page)).toContainText('Stripe hasn’t confirmed it yet. This page updates as soon as it does.');
  await expect(page).toHaveURL(/\/account\/orders$/);

  // The payment completes; the server marks the order paid from another request (as the webhook will), and the open page
  // hears it on the stream.
  const outside = await playwright.request.newContext();
  const paid = await outside.get(`${stub}/__pay/${sessionId}`, { maxRedirects: 0 });
  expect(paid.status()).toBe(303);
  await outside.dispose();
  const again = await page.request.post(`/api/orders/${orderId}/confirm-payment`, { headers: { Origin: origin(page) }, data: { sessionId } });
  expect(await again.json()).toEqual({ status: 'paid' });
  await expect(banner(page).getByRole('heading', { name: 'Payment received' })).toBeVisible();
  await expect(banner(page)).toContainText('1 fix · $690');

  await page.waitForTimeout(1500);
  const orders = seen.filter((s) => s.path.startsWith('/api/orders'));
  expect(orders.filter((s) => s.path.endsWith('/confirm-payment'))).toHaveLength(1);
  // The banner's read, plus the orders list's own load and its read for the order's status event (Task 8).
  expect(orders.filter((s) => s.method === 'GET' && s.path === `/api/orders/${orderId}`)).toHaveLength(2);
  expect(orders.filter((s) => s.method === 'GET' && s.path === '/api/orders')).toHaveLength(1);
  expect(orders).toHaveLength(4);
});

test('declined (an expired, unpaid session): the board copy; Try again opens a new Stripe page', async ({ page }) => {
  const ids = await setup(page, 1);
  const { orderId, sessionId, stub } = await orderWithSession(page, ids);
  const expired = await page.request.post(`${stub}/__expire/${sessionId}`);
  expect(expired.status()).toBe(200);
  await page.goto(`/account/orders?paid=${orderId}&session_id=${sessionId}`);
  const b = banner(page);
  await expect(b.getByRole('heading', { name: 'The payment didn’t go through' })).toBeVisible();
  await expect(b).toContainText('Your bank declined it, and nothing was charged. Try another card, or ask your bank to allow the payment.');
  await expect(b).toContainText('Your scans and the quote are saved.');
  await expect(b.getByRole('link', { name: 'Back to workflows' })).toHaveAttribute('href', '/account');
  await b.getByRole('button', { name: 'Try again' }).click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(page.url()).not.toContain(sessionId);
});

test('cancelled on the Stripe page: "Payment cancelled" with the quote; Continue to payment opens a new session (the old one expired)', async ({ page }) => {
  const ids = await setup(page, 2);
  const { sessionId, stub } = await orderWithSession(page, ids);
  await page.goto(`${stub}/pay/${sessionId}`);
  await page.getByRole('link', { name: 'Cancel' }).click();
  await expect(page).toHaveURL(/\/account\/orders$/);
  const b = banner(page);
  await expect(b.getByRole('heading', { name: 'Payment cancelled' })).toBeVisible();
  await expect(b).toContainText('Nothing was charged. Your quote for 2 fixes, $1,380, stays in your account.');
  await b.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(page.url()).not.toContain(sessionId);
});

test('already paid: "Continue to payment" on a session Stripe completed shows "Payment received" with the order link, not "try again"', async ({ page, playwright }) => {
  const ids = await setup(page, 1);
  const { orderId, sessionId, stub } = await orderWithSession(page, ids);
  await page.goto(`/account/orders?cancelled=${orderId}`);
  await expect(banner(page).getByRole('heading', { name: 'Payment cancelled' })).toBeVisible();
  // Paid in another tab meanwhile; the webhook has not arrived yet.
  const outside = await playwright.request.newContext();
  expect((await outside.get(`${stub}/__pay/${sessionId}`, { maxRedirects: 0 })).status()).toBe(303);
  await outside.dispose();
  const seen = apiLog(page);
  await banner(page).getByRole('button', { name: 'Continue to payment' }).click();
  await expect(banner(page).getByRole('heading', { name: 'Payment received' })).toBeVisible();
  await expect(banner(page).getByRole('link', { name: 'See the order' })).toHaveAttribute('href', `#order-${orderId}`);
  await expect(banner(page).getByText('We couldn’t open the payment page just now. Try again in a minute.')).toHaveCount(0);
  expect(seen.filter((s) => s.path.endsWith('/checkout'))).toHaveLength(1);
  await expect(page).toHaveURL(/\/account\/orders$/);
});

test('paid, then cancelled by the client: the open return page shows the cancelled state from the server, never "Try again"; a later return says the same', async ({ page, playwright }) => {
  const ids = await setup(page, 1);
  const { orderId, sessionId, stub } = await orderWithSession(page, ids);
  await page.goto(`/account/orders?paid=${orderId}&session_id=${sessionId}`);
  await expect(banner(page).getByRole('heading', { name: 'We’re confirming your payment' })).toBeVisible();

  // The customer pays; Stripe calls the webhook; the banner turns to "Payment received" from the order's event.
  const outside = await playwright.request.newContext();
  expect((await outside.get(`${stub}/__pay/${sessionId}`, { maxRedirects: 0 })).status()).toBe(303);
  await outside.dispose();
  expect((await page.request.post('/api/test/stripe-event', { headers: { Origin: origin(page) }, data: { type: 'checkout.session.completed', sessionId } })).status()).toBe(200);
  await expect(banner(page).getByRole('heading', { name: 'Payment received' })).toBeVisible();

  // Cancelled before any input (Task 11): the server's status event moves the banner.
  expect((await page.request.post(`/api/orders/${orderId}/cancel`, { headers: { Origin: origin(page) }, data: {} })).status()).toBe(200);
  await expect(banner(page).getByRole('heading', { name: 'This order was cancelled' })).toBeVisible();
  await expect(banner(page)).toContainText('We’re refunding your payment.');
  await expect(banner(page).getByRole('link', { name: 'See the order' })).toHaveAttribute('href', `#order-${orderId}`);
  await expect(banner(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(banner(page).getByRole('heading', { name: 'The payment didn’t go through' })).toHaveCount(0);

  // Coming back from Stripe again (the same return URL): confirm-payment answers the order's real state.
  await page.goto(`/account/orders?paid=${orderId}&session_id=${sessionId}`);
  await expect(banner(page).getByRole('heading', { name: 'This order was cancelled' })).toBeVisible();
  await expect(banner(page).getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await expect(page.locator(`#order-${orderId}`).getByTestId('order-status')).toHaveText('Cancelled');
});

test('the webhook confirms a pending return; "See the invoice" appears on the invoice event with no request; email 3 carries the PDF', async ({ page, playwright }) => {
  const ids = await setup(page, 1);
  const email = lastEmail;
  const { orderId, sessionId, stub } = await orderWithSession(page, ids);
  const seen = apiLog(page);
  await page.goto(`/account/orders?paid=${orderId}&session_id=${sessionId}`);
  await expect(banner(page).getByRole('heading', { name: 'We’re confirming your payment' })).toBeVisible();

  // The customer pays; Stripe calls the webhook (the test hook signs the event as Stripe does and hands it over).
  const outside = await playwright.request.newContext();
  expect((await outside.get(`${stub}/__pay/${sessionId}`, { maxRedirects: 0 })).status()).toBe(303);
  await outside.dispose();
  const hook = await page.request.post('/api/test/stripe-event', { headers: { Origin: origin(page) }, data: { type: 'checkout.session.completed', sessionId } });
  expect(hook.status()).toBe(200);
  expect(await hook.json()).toMatchObject({ received: true });

  await expect(banner(page).getByRole('heading', { name: 'Payment received' })).toBeVisible();
  // The invoice job runs from the commit, Holded (the stub) issues the invoice, and its event adds the link.
  await expect(banner(page).getByRole('link', { name: 'See the invoice' })).toHaveAttribute('href', `/account/billing#invoice-${orderId}`);
  const number = (await (await page.request.get(`/api/orders/${orderId}`)).json()).number as number;
  await expect.poll(async () => (await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`)).json())
    .toMatchObject({ subject: `Order #${number} confirmed`, attachments: [expect.stringMatching(/^invoice-F26\d{4}\.pdf$/)] });

  // One confirm and one order read for the banner; the orders list loads once and reads the order once for its status
  // event (Task 8); the invoice event needed no request.
  const orders = seen.filter((s) => s.path.startsWith('/api/orders'));
  expect(orders.filter((s) => s.path.endsWith('/confirm-payment'))).toHaveLength(1);
  expect(orders.filter((s) => s.method === 'GET' && s.path === `/api/orders/${orderId}`)).toHaveLength(2);
  expect(orders.filter((s) => s.method === 'GET' && s.path === '/api/orders')).toHaveLength(1);
  expect(orders).toHaveLength(4);
});
