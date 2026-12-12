import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 3, Task 10 against the Node API bundle and the stubs: delivery (board Portal-Delivery #1), "It's live" with email 6,
// the result (#2) with the same three figures as email 7, "Write to us", and the page updating from stream events only.
// The admin acts through the admin API in a second browser context (ADMIN_EMAILS in scripts/e2e-api.mjs lists admin@acme-e2e.io; each spec file that signs in an admin has its own address).
let counter = 0;
const ADMIN = 'admin@acme-e2e.io';

async function signIn(page: Page, email: string): Promise<void> {
  counter += 1;
  const ip = `198.33.${counter % 250}.${(counter * 11) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

const origin = (page: Page) => new URL(page.url()).origin;

/** A signed-in client with billing, one saved workflow and a paid order (data_requested). */
async function paidOrder(page: Page) {
  const email = `delivery${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: origin(page) };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-del-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'support-inbox.json', workflow }], source: 'upload' } });
  const id = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', { headers: hdr, data: { workflowIds: [id], currency: 'USD', acceptTerms: true } });
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} });
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(((await co.json()) as { url: string }).url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  expect((await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } })).status()).toBe(200);
  return { orderId, email };
}

/** The admin: an API session of its own (code + verify, no page), signed in once for the file. */
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
let adminCtx: Promise<APIRequestContext> | null = null;
function adminSession(playwright: PlaywrightWorkerArgs['playwright']) {
  adminCtx ??= (async () => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const ip = '198.44.1.1';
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
  const page = { request: await adminSession(playwright) };
  const h = { Origin: BASE };
  const post = async (path: string, data: unknown) => {
    const res = await page.request.post(path, { headers: h, data });
    expect(res.status(), path).toBe(200);
  };
  const upload = async (orderId: string, kind: 'fixed' | 'report', name: string) => {
    const file = kind === 'fixed' ? { name, mimeType: 'application/json', buffer: Buffer.from('{"nodes":[],"connections":{}}') } : { name, mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% report\n%%EOF\n') };
    const res = await page.request.post(`/api/admin/orders/${orderId}/deliverables`, { headers: h, multipart: { kind, file } });
    expect(res.status(), `${kind} upload`).toBe(200);
  };
  return {
    upload,
    status: (orderId: string, to: string) => post(`/api/admin/orders/${orderId}/status`, { to }),
    testing: (orderId: string) => post(`/api/admin/orders/${orderId}/testing`, { testedOn: 16, equalOn: 16 }),
    measurement: (orderId: string) => post(`/api/admin/orders/${orderId}/measurement`, { weekBeforeMinor: 8410, runsBefore: 100, weeks: [{ costMinor: 3160, runs: 100 }] }),
  };
}

const lastMail = (page: Page, email: string) => async () => {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? ((await res.json()) as { subject: string; text: string }) : null;
};
const madridDay = (ms: number) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'short' }).format(new Date(ms));
const apiLog = (page: Page): Request[] => {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
};
const paths = (rs: Request[]) => rs.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);

test('delivered (Portal-Delivery #1): the import steps, both files and "Write to us" appear from the event; a replaced file redraws without losing focus', async ({ page, playwright }) => {
  const o = await paidOrder(page);
  const adm = await adminApi(playwright);
  await adm.status(o.orderId, 'in_progress');
  await page.goto('about:blank');
  const seen = apiLog(page);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('In progress');
  await expect(card.getByTestId('put-it-live')).toHaveCount(0);

  // The admin uploads both files while it is in progress (no event for a client yet), enters the testing and delivers.
  await adm.upload(o.orderId, 'fixed', 'support-inbox.fixed.json');
  await adm.upload(o.orderId, 'report', 'report.pdf');
  await adm.testing(o.orderId);
  await adm.status(o.orderId, 'delivered');
  await expect(card.getByTestId('order-status')).toHaveText('Delivered');
  const delivered = card.getByTestId('delivered');
  await expect(delivered).toContainText('support-inbox · your fixed copy is ready');
  await expect(delivered.getByRole('link', { name: 'support-inbox.fixed.json' })).toHaveAttribute('href', /\/api\/orders\/.+\/files\/.+/);
  await expect(delivered.getByRole('link', { name: 'report.pdf' })).toBeVisible();
  await expect(delivered).toContainText('Tested on 16 of your past inputs: same results on all 16.');

  const live = card.getByTestId('put-it-live');
  await expect(live.getByRole('heading', { name: 'Put it live' })).toBeVisible();
  const steps = live.locator('.ord-step');
  await expect(steps).toHaveText([
    '1In n8n, open Workflows › ⋯ › Import from file, and choose the .json.',
    '2Pick your credentials on the nodes marked in the report.Credentials are never inside the file, so n8n asks for them once.',
    '3Deactivate the old workflow, then activate the new one.Keep the old one for a week in case you want to switch back.',
    '4Tell us it’s live. The measurement week starts then.',
  ]);
  // One primary button on the page: "It’s live".
  await expect(page.locator('main .bp')).toHaveCount(1);
  await expect(live.getByRole('button', { name: 'It’s live' })).toHaveClass(/\bbp\b/);

  // "Write to us": a mailto to hello@datonum.com with the order number in the subject.
  const detail = await (await page.request.get(`/api/orders/${o.orderId}`)).json();
  const help = live.getByRole('link', { name: 'Something doesn’t work? Write to us' });
  const href = (await help.getAttribute('href'))!;
  expect(href.startsWith('mailto:hello@datonum.com?subject=')).toBe(true);
  expect(decodeURIComponent(href.split('subject=')[1]!)).toContain(`Order #${detail.number}`);

  // Focus on "Write to us", then a `files` event (the admin replaces the report): the card redraws, focus stays on the link.
  await help.focus();
  await expect(help).toBeFocused();
  const before = seen.length;
  await adm.upload(o.orderId, 'report', 'report-v2.pdf');
  await expect(delivered.getByRole('link', { name: 'report-v2.pdf' })).toBeVisible();
  await expect(live.getByRole('link', { name: 'Something doesn’t work? Write to us' })).toBeFocused();
  await page.waitForTimeout(500);
  // Only the order the event named was read: no timer, no list.
  expect(paths(seen.slice(before)).every((p) => p === `GET /api/orders/${o.orderId}`)).toBe(true);
});

test('"It’s live" by keyboard: Measuring until the date 7 days on, email 6 with that date, and no polling', async ({ page, playwright }) => {
  await page.clock.install();
  const o = await paidOrder(page);
  const adm = await adminApi(playwright);
  await adm.status(o.orderId, 'in_progress');
  await adm.upload(o.orderId, 'fixed', 'support-inbox.fixed.json');
  await adm.upload(o.orderId, 'report', 'report.pdf');
  await adm.testing(o.orderId);
  await adm.status(o.orderId, 'delivered');
  await page.goto('about:blank');
  const seen = apiLog(page);
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  const button = card.getByRole('button', { name: 'It’s live' });
  await expect(button).toBeVisible();
  await button.focus();
  await expect(button).toBeFocused();
  await page.keyboard.press('Enter');

  await expect(card.getByTestId('order-status')).toContainText('Measuring until');
  await expect(card.getByTestId('put-it-live')).toHaveCount(0);
  const detail = await (await page.request.get(`/api/orders/${o.orderId}`)).json();
  expect(detail.status).toBe('measuring');
  expect(detail.measureUntil - detail.liveAt).toBe(7 * 86_400_000);
  const until = madridDay(detail.measureUntil);
  await expect(card.getByTestId('order-status')).toHaveText(`Measuring until ${until}`);
  // Focus has not fallen to <body>: it is on the card.
  await expect(card).toBeFocused();
  await expect(page.locator('main .bp')).toHaveCount(0);

  const email = o.email;
  await expect.poll(async () => (await lastMail(page, email)())?.subject).toBe('Measuring your saving from today');
  const mail = (await lastMail(page, email)())!;
  expect(mail.text).toContain(`On ${until} we’ll ask for your provider invoice or usage export for both weeks`);
  expect(mail.text).toContain('Thanks, we see support-inbox is live. We compare the 7 days before the change with the 7 days from today.');

  // A second click is impossible (the button is gone); a stale one is a 409 and the page just reads the order again.
  const settled = seen.length;
  await page.clock.fastForward('10:00');
  await page.waitForTimeout(1_000);
  expect(paths(seen.slice(settled))).toEqual([]);
  expect(paths(seen).filter((p) => p === 'GET /api/stream')).toHaveLength(1);
});

test('done (Portal-Delivery #2): the three figures, the payback sentence and the two actions; the same figures as email 7', async ({ page, playwright }) => {
  const o = await paidOrder(page);
  const adm = await adminApi(playwright);
  await adm.status(o.orderId, 'in_progress');
  await adm.upload(o.orderId, 'fixed', 'support-inbox.fixed.json');
  await adm.upload(o.orderId, 'report', 'report.pdf');
  await adm.testing(o.orderId);
  await adm.status(o.orderId, 'delivered');
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await card.getByRole('button', { name: 'It’s live' }).click();
  await expect(card.getByTestId('order-status')).toContainText('Measuring until');
  await adm.measurement(o.orderId);
  await adm.status(o.orderId, 'done');

  await expect(card.getByTestId('order-status')).toHaveText('Done');
  const result = card.getByTestId('result');
  await expect(result.getByRole('heading', { name: 'support-inbox · the saving, from your invoice' })).toBeVisible();
  const tiles = result.locator('.ord-tile');
  await expect(tiles).toHaveText(['Week before$84.10', 'Week after$31.60', 'Saved per week$52.50']);
  await expect(result).toContainText('At this rate the fix pays back its $690 in about 14 weeks.');
  await expect(result).toContainText('Both weeks come from your provider’s invoice for the same model and API key. Run counts were similar in both weeks: 100 and 100.');
  const pdf = result.getByRole('link', { name: 'Result as PDF' });
  const dl = page.waitForEvent('download');
  await pdf.click();
  expect((await dl).suggestedFilename()).toBe('report.pdf');
  await expect(result.getByRole('link', { name: 'Scan another workflow' })).toHaveAttribute('href', '/account');
  await expect(page.locator('main .bp')).toHaveCount(0);

  // Email 7 carries the same three figures.
  const email = o.email;
  await expect.poll(async () => (await lastMail(page, email)())?.subject).toBe('The result for support-inbox: $52.50 saved a week');
  const mail = (await lastMail(page, email)())!;
  for (const [label, value] of [['Week before', '$84.10'], ['Week after', '$31.60'], ['Saved per week', '$52.50']]) expect(mail.text).toContain(`${label}  ${value}`);
});
