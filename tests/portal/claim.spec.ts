import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 3, Task 11 against the Node API bundle and the stubs: the guarantee claim (board Portal-Delivery #3) and cancelling
// before inputs. The admin acts through the admin API in its own request context (ADMIN_EMAILS lists claims-admin@acme-e2e.io in
// scripts/e2e-api.mjs); /api/test/age-order moves an order back in time, so day 91 is reached without a clock the server trusts.
let counter = 0;
// Its own admin address (the second in ADMIN_EMAILS): sign-in codes are rate limited per address, and delivery.spec signs in
// admin@acme-e2e.io right after this file.
const ADMIN = 'claims-admin@acme-e2e.io';
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;

async function signIn(page: Page, email: string): Promise<void> {
  counter += 1;
  const ip = `198.51.${counter % 250}.${(counter * 13) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

const hdr = { Origin: BASE };

/** A signed-in client with billing and a paid order (data_requested) for one M workflow; `spend` states the monthly spend. */
async function paidOrder(page: Page, spend?: number) {
  const email = `claim${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-claim-${counter}`;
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
  return { orderId, email, number, sessionId: m[2]! };
}

let adminCtx: Promise<APIRequestContext> | null = null;
function adminSession(playwright: PlaywrightWorkerArgs['playwright']) {
  adminCtx ??= (async () => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: hdr });
    const ip = '198.55.1.1';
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

async function adminApi(playwright: PlaywrightWorkerArgs['playwright']) {
  const ctx = await adminSession(playwright);
  const post = async (path: string, data: unknown) => {
    const res = await ctx.post(path, { headers: hdr, data });
    expect(res.status(), path).toBe(200);
  };
  const upload = async (orderId: string, kind: 'fixed' | 'report') => {
    const file = kind === 'fixed'
      ? { name: 'lead-router.fixed.json', mimeType: 'application/json', buffer: Buffer.from('{"nodes":[],"connections":{}}') }
      : { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% report\n%%EOF\n') };
    expect((await ctx.post(`/api/admin/orders/${orderId}/deliverables`, { headers: hdr, multipart: { kind, file } })).status()).toBe(200);
  };
  return {
    post,
    /** in_progress → delivered with both files and the testing. */
    deliver: async (orderId: string) => {
      await post(`/api/admin/orders/${orderId}/status`, { to: 'in_progress' });
      await upload(orderId, 'fixed');
      await upload(orderId, 'report');
      await post(`/api/admin/orders/${orderId}/testing`, { testedOn: 16, equalOn: 16 });
      await post(`/api/admin/orders/${orderId}/status`, { to: 'delivered' });
    },
  };
}

const lastMail = (page: Page, email: string) => async () => {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? ((await res.json()) as { subject: string; text: string; attachments: string[] }) : null;
};
const apiLog = (page: Page): Request[] => {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
};
const paths = (rs: Request[]) => rs.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);

/**
 * A done order with the guarantee (stated $1,000 on an M fix, the proof checked at $1,000), measured over `weeks` weeks at
 * $52.50 saved each. 13 weeks cover the 90 days, so the saving is checked (QA36); fewer leave it to the admin.
 */
async function doneOrder(page: Page, playwright: PlaywrightWorkerArgs['playwright'], weeks = 1) {
  const o = await paidOrder(page, 1000);
  const adm = await adminApi(playwright);
  await adm.deliver(o.orderId);
  expect((await page.request.post(`/api/orders/${o.orderId}/live`, { headers: hdr, data: {} })).status()).toBe(200);
  await adm.post(`/api/admin/orders/${o.orderId}/measurement`, { weekBeforeMinor: 8410, runsBefore: 100, weeks: Array.from({ length: weeks }, () => ({ costMinor: 3160, runs: 100 })) });
  await adm.post(`/api/admin/orders/${o.orderId}/status`, { to: 'done' });
  await adm.post(`/api/admin/orders/${o.orderId}/spend-proof`, { checked: true, monthlySpendMinor: 100_000, provider: 'openai' });
  return o;
}

test('claim (Portal-Delivery #3): not before day 90; on day 91 the panel with the four figures and "within 5 working days"; sent by keyboard; the admin email', async ({ page, playwright }) => {
  const o = await doneOrder(page, playwright, 13);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('Done');
  // The day it went live: no claim yet.
  await expect(card.getByRole('button', { name: 'Ask for your money back' })).toHaveCount(0);
  expect((await page.request.post(`/api/orders/${o.orderId}/claim`, { headers: hdr, data: {} })).status()).toBe(409);

  // Day 91: the page shows the panel at its next load.
  expect((await page.request.post('/api/test/age-order', { headers: hdr, data: { orderId: o.orderId, days: 91 } })).status()).toBe(200);
  await page.clock.install();
  await page.goto('about:blank');
  const seen = apiLog(page);
  await page.goto('/account/orders');
  const open = card.getByRole('button', { name: 'Ask for your money back' });
  await expect(open).toBeVisible();
  await open.focus();
  await page.keyboard.press('Enter');

  const dialog = page.getByRole('dialog', { name: 'Ask for your money back' });
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('.odlg-sub')).toHaveText(new RegExp(`^Order #${o.number} · lead-router · Size M · \\$690\\. Paid \\d+ \\w{3}, live \\d+ \\w{3}\\.$`));
  await expect(dialog.locator('.cdlg-row')).toHaveText([
    'Days since it went live91 of 90',
    'Saved so far, from your invoices$682.50',
    'Price of the fix$690',
    'Your monthly model spend$1,000+ · checked',
  ]);
  await expect(dialog.locator('.cdlg-note')).toHaveText('The fix saved less than its price in 90 days, so the guarantee applies. We refund $690 to the card you paid with, within 5 working days.');
  await expect(dialog).toContainText('You keep the fixed workflow.');
  // One primary button in the panel: "Request refund".
  await expect(dialog.locator('.bp')).toHaveCount(1);
  await expect(dialog.getByRole('button', { name: 'Request refund' })).toHaveClass(/\bbp\b/);
  // Focus starts in the message field; type, then Tab to "Request refund" and send.
  const field = dialog.getByLabel(/Anything you want to tell us\?/);
  await expect(field).toBeFocused();
  await page.keyboard.type('Volume doubled in week 6.');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(dialog.getByRole('button', { name: 'Request refund' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(dialog).toHaveCount(0);
  await expect(card.getByTestId('claim')).toContainText('We got your refund request on');
  await expect(card.getByRole('button', { name: 'Ask for your money back' })).toHaveCount(0);
  await expect(page.locator('body')).not.toBeFocused();

  await expect.poll(async () => (await lastMail(page, ADMIN)())?.subject).toBe(`Guarantee claim: order #${o.number}`);
  expect((await lastMail(page, ADMIN)())!.text).toContain('Volume doubled in week 6.');
  // A second claim is refused while this one is open.
  const again = await page.request.post(`/api/orders/${o.orderId}/claim`, { headers: hdr, data: {} });
  expect(again.status()).toBe(409);
  expect(await again.json()).toEqual({ error: 'claim_open' });

  // No polling: ten minutes later the page asked for nothing but the order its event named.
  const settled = seen.length;
  await page.clock.fastForward('10:00');
  await page.waitForTimeout(1_000);
  expect(paths(seen.slice(settled))).toEqual([]);
  expect(paths(seen).filter((p) => p === 'GET /api/stream')).toHaveLength(1);
});

test('the guarantee refund: email 8 with the credit note, the order refunded on the open page', async ({ page, playwright }) => {
  const o = await doneOrder(page, playwright);
  expect((await page.request.post('/api/test/age-order', { headers: hdr, data: { orderId: o.orderId, days: 91 } })).status()).toBe(200);
  // One week entered (QA36): the panel promises to check the invoices instead of the board's saving sentence.
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await card.getByRole('button', { name: 'Ask for your money back' }).click();
  const dialog = page.getByRole('dialog', { name: 'Ask for your money back' });
  await expect(dialog.locator('.cdlg-note')).toHaveText('Ask for your money back and we’ll check your provider invoices for the 90 days.');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  expect((await page.request.post(`/api/orders/${o.orderId}/claim`, { headers: hdr, data: {} })).status()).toBe(200);
  await expect(card.getByTestId('claim')).toContainText('We got your refund request on');
  const adm = await adminApi(playwright);
  await adm.post(`/api/admin/orders/${o.orderId}/refund`, { reason: 'guarantee' });
  await expect(card.getByTestId('order-status')).toHaveText('Refunded');
  await expect(card.getByTestId('claim')).toHaveCount(0);
  await expect.poll(async () => (await lastMail(page, o.email)())?.subject).toBe(`Refund for order #${o.number} sent`);
  const mail = (await lastMail(page, o.email)())!;
  expect(mail.text).toContain('We’ve refunded $690 to the card you paid with.');
  expect(mail.text).toContain('so the guarantee applied');
  expect(mail.attachments).toEqual([expect.stringMatching(/^credit-note-R26\d{4}\.pdf$/)]);
});

test('cancel before inputs, by keyboard: the question, then Cancelled at once and email 8; focus stays on the card', async ({ page }) => {
  const o = await paidOrder(page);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
  // One primary on the page: "Upload inputs". "Cancel order" is a quiet link.
  await expect(page.locator('main .bp')).toHaveCount(1);
  const cancel = card.getByRole('button', { name: 'Cancel order' });
  await cancel.focus();
  await page.keyboard.press('Enter');
  const ask = card.getByTestId('cancel');
  await expect(ask).toContainText(`Cancel order #${o.number}? We refund $690 to the card you paid with, within 5 working days.`);
  // The safe answer has focus; "Keep the order" closes the question and gives focus back to "Cancel order".
  await expect(ask.getByRole('button', { name: 'Keep the order' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(card.getByRole('button', { name: 'Cancel order' })).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await expect(ask.getByRole('button', { name: 'Cancel and refund' })).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(card.getByTestId('order-status')).toHaveText('Cancelled');
  await expect(card.getByTestId('cancel')).toHaveCount(0);
  await expect(card.getByTestId('inputs-card')).toHaveCount(0);
  await expect(card).toBeFocused();
  await expect.poll(async () => (await lastMail(page, o.email)())?.subject).toBe(`Refund for order #${o.number} sent`);
  const mail = (await lastMail(page, o.email)())!;
  expect(mail.text).toContain('You cancelled the order before sending inputs, so we refunded it in full.');
  expect(mail.attachments).toEqual([expect.stringMatching(/^credit-note-R26\d{4}\.pdf$/)]);
  // The order stays cancelled after the refund ran; an upload is refused.
  await page.reload();
  await expect(card.getByTestId('order-status')).toHaveText('Cancelled');
  const up = await page.request.post(`/api/orders/${o.orderId}/inputs`, {
    headers: hdr, multipart: { confirmNoPersonalData: 'true', file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[{"a":1}]') } },
  });
  expect(up.status()).toBe(409);
});

test('no "Cancel order" once inputs have arrived', async ({ page }) => {
  const o = await paidOrder(page);
  const up = await page.request.post(`/api/orders/${o.orderId}/inputs`, {
    headers: hdr, multipart: { confirmNoPersonalData: 'true', file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[{"a":1},{"a":2}]') } },
  });
  expect(up.status()).toBe(200);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('inputs-sent')).toBeVisible();
  await expect(card.getByRole('button', { name: 'Cancel order' })).toHaveCount(0);
  const res = await page.request.post(`/api/orders/${o.orderId}/cancel`, { headers: hdr, data: {} });
  expect(res.status()).toBe(409);
  expect(await res.json()).toEqual({ error: 'inputs_received' });
});
