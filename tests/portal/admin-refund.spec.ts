import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 4, Task 9 against the Node API bundle and the stubs: the back office's refund dialog (board Backoffice-Refund). A guarantee
// refund of a claim runs the three steps (the client gets the refund email, the order shows Refunded); a partial refund above what
// is left shows the server's error inline; a refund Stripe failed afterwards is retried from the panel with the same credit
// note, and the dialog offers the retry (or, after a second confirm, a new credit note) when a failed refund holds one.
// ADMIN_EMAILS (scripts/e2e-api.mjs) lists refund-admin@acme-e2e.io for this file only.
const ADMIN = 'refund-admin@acme-e2e.io';
let counter = 0;
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, email: string, back: RegExp = /\/account$/): Promise<void> {
  counter += 1;
  const ip = `198.62.${counter % 250}.${(counter * 17) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  if (!/\/sign-in/.test(page.url())) await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(back);
}

const origin = (page: Page) => new URL(page.url()).origin;

/** A signed-in client (own context) with a paid M order (data_requested); `spend` states the monthly spend for the guarantee. */
async function paidOrder(browser: Browser, spend?: number) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const email = `arefund${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: origin(page) };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: `Kite Labs ${counter}`, billingEmail: 'ap@kite.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-ar-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'lead-router.json', workflow }], source: 'upload' } });
  const id = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', { headers: hdr, data: { workflowIds: [id], currency: 'USD', acceptTerms: true, ...(spend ? { statedMonthlySpend: spend } : {}) } });
  expect(made.status()).toBe(201);
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} });
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(((await co.json()) as { url: string }).url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  expect((await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } })).status()).toBe(200);
  const number = ((await (await page.request.get(`/api/orders/${orderId}`)).json()) as { number: number }).number;
  return { ctx, page, hdr, email, orderId, number, stripe: m[1]!, pi: `pi_${m[2]!.slice(3)}` };
}

let adminCtx: BrowserContext | null = null;
let admin: Page;
test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await admin.goto('/admin');
  await expect(admin).toHaveURL(/\/sign-in\?return=%2Fadmin$/);
  await signIn(admin, ADMIN, /\/admin$/);
});
test.afterAll(async () => {
  await adminCtx?.close();
});

const aHdr = () => ({ Origin: origin(admin) });
const adminPost = async (path: string, data: unknown) => {
  const res = await admin.request.post(path, { headers: aHdr(), data });
  expect(res.status(), path).toBe(200);
};
type Detail = { status: string; refunds: { id: string; amountMinor: number; stripeRefundId: string | null; holdedCreditNoteId: string | null; finishedAt: number | null; steps: { failed?: unknown; retriedBy?: string } }[] };
const detail = async (orderId: string) => (await (await admin.request.get(`/api/admin/orders/${orderId}`)).json()) as Detail;
const lastMail = (page: Page, email: string) => async () => {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? ((await res.json()) as { subject: string; text: string }) : null;
};

/** The order from "claim filed" to day 91: delivered, live, measured, done, spend proof checked. */
async function claimedOrder(browser: Browser) {
  const o = await paidOrder(browser, 1000);
  await adminPost(`/api/admin/orders/${o.orderId}/status`, { to: 'in_progress' });
  for (const [kind, file] of [
    ['fixed', { name: 'lead-router.fixed.json', mimeType: 'application/json', buffer: Buffer.from('{"nodes":[],"connections":{}}') }],
    ['report', { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% report\n%%EOF\n') }],
  ] as const) {
    expect((await admin.request.post(`/api/admin/orders/${o.orderId}/deliverables`, { headers: aHdr(), multipart: { kind, file } })).status()).toBe(200);
  }
  await adminPost(`/api/admin/orders/${o.orderId}/testing`, { testedOn: 16, equalOn: 16 });
  await adminPost(`/api/admin/orders/${o.orderId}/status`, { to: 'delivered' });
  expect((await o.page.request.post(`/api/orders/${o.orderId}/live`, { headers: o.hdr, data: {} })).status()).toBe(200);
  await adminPost(`/api/admin/orders/${o.orderId}/measurement`, { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] });
  await adminPost(`/api/admin/orders/${o.orderId}/status`, { to: 'done' });
  await adminPost(`/api/admin/orders/${o.orderId}/spend-proof`, { checked: true, monthlySpendMinor: 100_000, provider: 'openai' });
  expect((await o.page.request.post('/api/test/age-order', { headers: o.hdr, data: { orderId: o.orderId, days: 91 } })).status()).toBe(200);
  expect((await o.page.request.post(`/api/orders/${o.orderId}/claim`, { headers: o.hdr, data: { message: 'Volume went up.' } })).status()).toBe(200);
  return o;
}

const dialogOf = (page: Page) => page.getByRole('dialog', { name: /^Refund order #/ });

test('guarantee refund of a claim: the three steps, the client gets the refund email, the order shows Refunded', async ({ browser }) => {
  const o = await claimedOrder(browser);
  await o.page.goto('/account/orders');
  const card = o.page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('claim')).toContainText('We got your refund request on');

  await admin.goto(`/admin?order=${o.orderId}`);
  const panel = admin.getByTestId('order-panel');
  await panel.getByRole('button', { name: 'Refund order' }).click();
  const d = dialogOf(admin);
  await expect(d).toBeVisible();
  await expect(d.getByRole('heading', { level: 2 })).toHaveText(`Refund order #${o.number}`);
  await expect(d.getByTestId('refund-summary')).toContainText(/Kite Labs \d+ · lead-router\.json · Size M · \$690 paid by card on \d+ \w{3,4} \d{4}/);
  // The guarantee is the default, its sentence from the server's figures; one primary button.
  await expect(d.getByRole('radio', { name: /Guarantee, full refund/ })).toBeChecked();
  await expect(d).toContainText('Requested by the client on');
  await expect(d.locator('.bp')).toHaveCount(1);
  const steps = d.getByTestId('refund-steps').locator('li');
  await expect(steps).toHaveCount(3);
  await expect(steps.nth(0)).toContainText('Refund $690 to the card in Stripe');
  await expect(steps.nth(1)).toContainText(/Create a corrective invoice \(factura rectificativa\) in Holded for \S+/);
  await expect(steps.nth(2)).toContainText('Set the order to Refunded and email the client');
  await d.getByLabel('Internal note').fill('Claim checked against the invoices.');
  await d.getByRole('button', { name: 'Refund $690' }).click();

  await expect(d).toHaveCount(0);
  await expect(panel.getByRole('button', { name: 'Refund order' })).toBeFocused();
  await expect(card.getByTestId('order-status')).toHaveText('Refunded');
  await expect(panel.getByTestId('refund-state')).toContainText('Refunded');
  await expect.poll(async () => (await lastMail(o.page, o.email)())?.subject).toBe(`Refund for order #${o.number} sent`);
  const r = (await detail(o.orderId)).refunds;
  expect(r).toHaveLength(1);
  expect(r[0]).toMatchObject({ amountMinor: 69_000 });
  await o.ctx.close();
});

test('a partial refund above what is left shows the server\'s answer inline; Escape closes the dialog', async ({ browser }) => {
  const o = await paidOrder(browser);
  await admin.goto(`/admin?order=${o.orderId}`);
  const panel = admin.getByTestId('order-panel');
  await panel.getByRole('button', { name: 'Refund order' }).click();
  const d = dialogOf(admin);
  // No claim: the guarantee is not offered, "Other reason" is the default.
  await expect(d.getByRole('radio', { name: /Guarantee, full refund/ })).toBeDisabled();
  await expect(d.getByRole('radio', { name: /Other reason/ })).toBeChecked();
  await d.getByRole('radio', { name: /Partial refund/ }).check();
  await expect(d.getByLabel(/^Amount/)).toBeFocused();
  await d.getByLabel(/^Amount/).fill('700');
  await d.getByRole('button', { name: 'Refund $700' }).click();
  await expect(d.getByTestId('refund-status')).toHaveText('That is more than what is left to refund.');
  await expect(d).toBeVisible();
  await d.getByLabel(/^Amount/).fill('abc');
  await d.getByRole('button', { name: 'Refund' }).click();
  await expect(d.getByTestId('refund-status')).toHaveText('Enter an amount, for example 84.10.');
  await admin.keyboard.press('Escape');
  await expect(d).toHaveCount(0);
  expect((await detail(o.orderId)).refunds).toHaveLength(0);
  await o.ctx.close();
});

test('a refund Stripe failed afterwards: the dialog offers the retry; the panel retry reuses the credit note (one credit note)', async ({ browser }) => {
  const o = await paidOrder(browser);
  await admin.goto(`/admin?order=${o.orderId}`);
  const panel = admin.getByTestId('order-panel');
  await panel.getByRole('button', { name: 'Refund order' }).click();
  const d = dialogOf(admin);
  await d.getByRole('radio', { name: /Partial refund/ }).check();
  await d.getByLabel(/^Amount/).fill('100');
  await d.getByRole('button', { name: 'Refund $100' }).click();
  await expect(d).toHaveCount(0);
  await expect.poll(async () => (await detail(o.orderId)).refunds[0]?.finishedAt ?? null, { timeout: 15_000 }).not.toBeNull();
  const first = (await detail(o.orderId)).refunds[0]!;
  expect(first.holdedCreditNoteId).toBeTruthy();

  // Stripe reports the refund failed (the dashboard path): the row is marked failed and the panel offers Retry.
  expect((await o.page.request.post(`${o.stripe}/__refund-status/${first.stripeRefundId}/failed`)).status()).toBe(200);
  const ev = await o.page.request.post('/api/test/stripe-event', {
    headers: o.hdr,
    data: { type: 'refund.updated', object: { id: first.stripeRefundId, object: 'refund', status: 'failed', amount: 10_000, currency: 'usd', payment_intent: o.pi, failure_reason: 'expired_or_canceled_card', metadata: { orderId: o.orderId, refundId: first.id } } },
  });
  expect(ev.status()).toBe(200);
  await expect(panel.getByTestId('refund-state')).toContainText('Failed');

  // A new refund while a failed one holds a credit note: the dialog explains it and offers the retry.
  await panel.getByRole('button', { name: 'Refund order' }).click();
  await d.getByRole('radio', { name: /Partial refund/ }).check();
  await d.getByLabel(/^Amount/).fill('50');
  await d.getByRole('button', { name: 'Refund $50' }).click();
  const held = d.getByTestId('refund-held');
  await expect(held).toContainText('already holds a credit note');
  await expect(held.getByRole('button', { name: 'Retry that refund' })).toHaveClass(/\bbp\b/);
  // "Refund with a new credit note" asks again before it does anything.
  await held.getByRole('button', { name: 'Refund with a new credit note' }).click();
  await expect(held.getByRole('button', { name: 'Yes, refund with a new credit note' })).toBeVisible();
  await held.getByRole('button', { name: 'Back' }).click();
  await held.getByRole('button', { name: 'Cancel' }).click();
  await expect(d).toHaveCount(0);
  expect((await detail(o.orderId)).refunds).toHaveLength(1);

  // Retry from the panel: a second refund row with the same credit note; Holded got one credit note.
  await panel.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect.poll(async () => (await detail(o.orderId)).refunds.length).toBe(2);
  await expect.poll(async () => (await detail(o.orderId)).refunds[1]?.finishedAt ?? null, { timeout: 15_000 }).not.toBeNull();
  const after = (await detail(o.orderId)).refunds;
  expect(after[0]!.steps.retriedBy).toBe(after[1]!.id);
  expect(new Set(after.map((r) => r.holdedCreditNoteId))).toEqual(new Set([first.holdedCreditNoteId]));
  await o.ctx.close();
});
