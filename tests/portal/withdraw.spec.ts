import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { WITHDRAWAL_CONSENT, dayText, withdrawalEndDate } from '../../src/lib/orderView';

// Plan 3b, Task 6: "Withdraw from contract" on an individual's order card (art. 11a CRD): the labelled control with its last
// day, the confirm step (by keyboard: focus to its first button, back to the control on "Keep the order", to the card once
// withdrawn), the card then Cancelled. Against the Node API bundle and the stubs; /api/test/age-order moves an order back in
// time, and the admin API delivers. The admin address is this file's own (scripts/e2e-api.mjs lists it in ADMIN_EMAILS).
let counter = 0;
const ADMIN = 'withdraw-admin@acme-e2e.io';
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
const hdr = { Origin: BASE };
const PRIVATE_BILLING = { kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle Mayor 1', city: 'Alicante', postcode: '03001' };
const BUSINESS_BILLING = { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' };

async function signIn(page: Page, email: string): Promise<void> {
  counter += 1;
  const ip = `198.59.${counter % 250}.${(counter * 19) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

/** A signed-in client and a paid order (data_requested) of one workflow: an individual in Spain unless `business`. */
async function paidOrder(page: Page, o: { business?: boolean } = {}) {
  const email = `withdraw${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  expect((await page.request.put('/api/billing', { headers: hdr, data: o.business ? BUSINESS_BILLING : PRIVATE_BILLING })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-withdraw-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'lead-router.json', workflow }], source: 'upload' } });
  const id = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', {
    headers: hdr,
    data: { workflowIds: [id], currency: o.business ? 'USD' : 'EUR', acceptTerms: true, ...(o.business ? {} : { withdrawalConsent: WITHDRAWAL_CONSENT.version }) },
  });
  expect(made.status()).toBe(201);
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} });
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(((await co.json()) as { url: string }).url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  expect((await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } })).status()).toBe(200);
  const order = (await (await page.request.get(`/api/orders/${orderId}`)).json()) as { number: number; paidAt: number };
  return { orderId, email, number: order.number, paidAt: order.paidAt };
}

let adminCtx: Promise<APIRequestContext> | null = null;
function adminSession(playwright: PlaywrightWorkerArgs['playwright']) {
  adminCtx ??= (async () => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: hdr });
    const ip = '198.60.1.1';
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

const lastMail = (page: Page, email: string) => async () => {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? ((await res.json()) as { subject: string; text: string }) : null;
};

test('withdraw by keyboard: the control and its last day, the confirm step, focus in and back, then Cancelled', async ({ page }) => {
  const o = await paidOrder(page);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
  const box = card.getByTestId('withdraw');
  await expect(box).toContainText(`You can withdraw until ${dayText(withdrawalEndDate(o.paidAt), true)}.`);
  // "Cancel order" (terms §10) stays next to it; one primary on the page ("Upload inputs").
  await expect(card.getByRole('button', { name: 'Cancel order' })).toBeVisible();
  await expect(page.locator('main .bp')).toHaveCount(1);

  const control = card.getByRole('button', { name: 'Withdraw from contract' });
  // QB6: a visible secondary (outlined) button, not a text link and not the primary.
  await expect(control).toHaveClass(/\bbtn\b/);
  await expect(control).toHaveClass(/\bbo\b/);
  await expect(control).not.toHaveClass(/\b(linkbtn|bp)\b/);
  expect(await control.evaluate((el) => getComputedStyle(el).boxShadow)).toMatch(/inset/);
  await control.focus();
  await page.keyboard.press('Enter');
  const step = card.getByRole('group', { name: `Withdraw from order #${o.number}?` });
  await expect(step).toContainText('We’ll cancel the order and refund the full amount within 14 days.');
  await expect(step).toContainText(`We’ll send the confirmation to ${o.email}. Name on the order: Ana López.`);
  // Focus moves to the step's first button; the step holds the page's one primary button.
  const keep = step.getByRole('button', { name: 'Keep the order' });
  await expect(keep).toBeFocused();
  await expect(page.locator('main .bp')).toHaveCount(1);
  await expect(step.getByRole('button', { name: 'Confirm withdrawal' })).toHaveClass(/\bbp\b/);
  // "Keep the order" closes it and gives focus back to the control.
  await page.keyboard.press('Enter');
  await expect(step).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Withdraw from contract' })).toBeFocused();
  await expect(page.locator('main .bp')).toHaveText('Upload inputs');

  await page.keyboard.press('Enter');
  await expect(keep).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(step.getByRole('button', { name: 'Confirm withdrawal' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(card.getByTestId('order-status')).toHaveText('Canceled');
  await expect(card.getByTestId('withdraw')).toHaveCount(0);
  await expect(card.getByTestId('cancel')).toHaveCount(0);
  await expect(card).toBeFocused();
  await expect.poll(async () => (await lastMail(page, o.email)())?.subject).toMatch(new RegExp(`^(We received your withdrawal from order #${o.number}|Refund for order #${o.number} sent)$`));
  await page.reload();
  await expect(card.getByTestId('order-status')).toHaveText('Canceled');
  await expect(card.getByTestId('withdraw')).toHaveCount(0);
});

test('after inputs the confirm step promises the share; past the last day the server says so and the card drops the control', async ({ page }) => {
  const o = await paidOrder(page);
  const up = await page.request.post(`/api/orders/${o.orderId}/inputs`, {
    headers: hdr, multipart: { confirmNoPersonalData: 'true', file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[{"a":1},{"a":2}]') } },
  });
  expect(up.status()).toBe(200);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await card.getByRole('button', { name: 'Withdraw from contract' }).click();
  const step = card.getByRole('group', { name: `Withdraw from order #${o.number}?` });
  await expect(step).toContainText('We’ll stop the work, cancel the order and refund the price of the work we haven’t done yet within 14 days. We’ll email you the amount.');
  // The page was drawn in time; the order is now 15 days old (the server's clock decides).
  expect((await page.request.post('/api/test/age-order', { headers: hdr, data: { orderId: o.orderId, days: 15 } })).status()).toBe(200);
  await step.getByRole('button', { name: 'Confirm withdrawal' }).click();
  await expect(card.getByRole('alert')).toHaveText('You can’t withdraw from this order anymore. Either the 14 days have passed or we’ve delivered the work.');
  await expect(card.getByTestId('withdraw')).toHaveCount(0);
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
});

test('no control for a business, nor once the work is delivered', async ({ page, playwright }) => {
  const b = await paidOrder(page, { business: true });
  await page.goto('/account/orders');
  await expect(page.locator(`#order-${b.orderId}`).getByTestId('order-status')).toHaveText('Data requested');
  await expect(page.locator(`#order-${b.orderId}`).getByTestId('withdraw')).toHaveCount(0);

  // A second client in the same page: sign the first one out.
  await page.context().clearCookies();
  await page.unrouteAll();
  const o = await paidOrder(page);
  const up = await page.request.post(`/api/orders/${o.orderId}/inputs`, {
    headers: hdr, multipart: { confirmNoPersonalData: 'true', file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[{"a":1},{"a":2}]') } },
  });
  expect(up.status()).toBe(200);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('withdraw')).toBeVisible();
  const adm = await adminSession(playwright);
  const post = async (path: string, data: unknown) => expect((await adm.post(path, { headers: hdr, data })).status(), path).toBe(200);
  await post(`/api/admin/orders/${o.orderId}/status`, { to: 'in_progress' });
  // Still in progress: the control stays (the stream event redraws the card).
  await expect(card.getByTestId('order-status')).toHaveText('In progress');
  await expect(card.getByTestId('withdraw')).toBeVisible();
  for (const kind of ['fixed', 'report'] as const) {
    const file = kind === 'fixed'
      ? { name: 'lead-router.fixed.json', mimeType: 'application/json', buffer: Buffer.from('{"nodes":[],"connections":{}}') }
      : { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% report\n%%EOF\n') };
    expect((await adm.post(`/api/admin/orders/${o.orderId}/deliverables`, { headers: hdr, multipart: { kind, file } })).status()).toBe(200);
  }
  await post(`/api/admin/orders/${o.orderId}/testing`, { testedOn: 16, equalOn: 16 });
  await post(`/api/admin/orders/${o.orderId}/status`, { to: 'delivered' });
  await expect(card.getByTestId('order-status')).toHaveText('Delivered');
  await expect(card.getByTestId('withdraw')).toHaveCount(0);
  const res = await page.request.post(`/api/orders/${o.orderId}/withdraw`, { headers: hdr, data: {} });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({ error: 'not_withdrawable' });
});
