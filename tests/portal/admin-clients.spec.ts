import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 4, Task 13 against the Node API bundle: the back office's Clients list and client page (board Backoffice, "clients"). A
// client with a paid order is listed under Clients (a plain account only under All); its row opens the client page; the admin
// edits the note (it survives a reload), downloads the invoice PDF, finds "Open in Holded" with the contact id, "New quote" opens
// prefilled with the email and "Email" shows for a client; an idle page sends nothing but the stream; both themes and 390 px.
// ADMIN_EMAILS (scripts/e2e-api.mjs) lists clients-admin@acme-e2e.io for this file only.
const ADMIN = 'clients-admin@acme-e2e.io';
let counter = 0;
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, email: string, back: RegExp = /\/account$/): Promise<void> {
  counter += 1;
  const ip = `198.63.${counter % 250}.${(counter * 13) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  if (!/\/sign-in/.test(page.url())) await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(back);
}

/** A signed-in client (own context) with billing, one saved workflow and a paid order. */
async function paidClient(browser: Browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const email = `aclients${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: new URL(page.url()).origin };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: `Quokka Labs ${counter}`, billingEmail: 'ap@quokka.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-ac-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'triage-bot.json', workflow }], source: 'upload' } });
  const wid = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', { headers: hdr, data: { workflowIds: [wid], currency: 'USD', acceptTerms: true } });
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} });
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(((await co.json()) as { url: string }).url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  expect((await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } })).status()).toBe(200);
  const { id: userId } = (await (await page.request.get('/api/me')).json()) as { id: string };
  return { ctx, page, email, orderId, userId, company: `Quokka Labs ${counter}` };
}

let adminCtx: BrowserContext;
let admin: Page;
let client: Awaited<ReturnType<typeof paidClient>>;
let plain: { ctx: BrowserContext; email: string };
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);

test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await admin.goto('/admin');
  await expect(admin).toHaveURL(/\/sign-in\?return=%2Fadmin$/);
  await signIn(admin, ADMIN, /\/admin$/);
  client = await paidClient(browser);
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const email = `aclients-plain${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  plain = { ctx, email };
});
test.afterAll(async () => {
  await adminCtx?.close();
  await client?.ctx.close();
  await plain?.ctx.close();
});

test('the list: Clients has the paid account, All also the plain one; search by company; an idle page sends nothing but the stream', async () => {
  const seen: string[] = [];
  admin.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) seen.push(`${r.method()} ${u.pathname}`);
  });
  await admin.goto('/admin/clients');
  const rows = admin.getByTestId('client-row');
  await expect(rows.filter({ hasText: client.company })).toBeVisible();
  await expect(rows.filter({ hasText: plain.email })).toHaveCount(0);
  await admin.getByRole('button', { name: 'All' }).click();
  await expect(rows.filter({ hasText: plain.email })).toBeVisible();
  await admin.getByRole('button', { name: 'Clients', exact: true }).click();
  await admin.getByRole('searchbox', { name: 'Search clients' }).fill(client.company.toUpperCase());
  await admin.getByRole('searchbox', { name: 'Search clients' }).press('Enter');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText(client.email);
  await expect(rows.first()).toContainText('$');
  await admin.getByRole('searchbox', { name: 'Search clients' }).fill('no-such-client-%');
  await admin.getByRole('searchbox', { name: 'Search clients' }).press('Enter');
  await expect(admin.getByText('No clients match the search.')).toBeVisible();
  await admin.waitForLoadState('networkidle');
  const n = seen.length;
  await admin.waitForTimeout(1_500);
  expect(seen.slice(n)).toEqual([]);
});

test('a client opens from Scans; the note persists; the invoice PDF downloads; Open in Holded carries the contact id; Email and New quote', async () => {
  await admin.goto('/admin/scans');
  await admin.getByTestId('scan-row').filter({ hasText: client.email }).getByRole('link', { name: client.email }).click();
  await expect(admin).toHaveURL(new RegExp(`/admin/client\\?id=${client.userId}$`));
  await expect(admin.getByRole('heading', { name: client.company })).toBeVisible();
  await expect(admin.getByText('Quokka Labs', { exact: false }).first()).toBeVisible();
  await expect(admin.locator('[data-fact="contact"]')).toContainText(client.email);
  await expect(admin.getByTestId('paid-total')).toContainText('$');
  await expect(admin.getByTestId('refunded-total')).toHaveText('—');

  // The note: typed, saved, still there after a reload.
  const note = `Agency with 6 instances ${Date.now()}`;
  await admin.getByLabel('Notes').fill(note);
  await admin.getByRole('button', { name: 'Save note' }).click();
  await expect(admin.getByText('Saved.')).toBeVisible();
  await admin.reload();
  await expect(admin.getByLabel('Notes')).toHaveValue(note);

  // The orders tab links to the order panel.
  const order = admin.getByTestId('client-order');
  await expect(order).toHaveCount(1);
  await expect(order.getByRole('link')).toHaveAttribute('href', `/admin?order=${client.orderId}`);

  // The invoice (issued by the job after payment) downloads as a PDF; Open in Holded names the contact.
  const detail = async () => (await (await admin.request.get(`/api/admin/clients/${client.userId}`)).json()) as { invoices: { orderId: string; number: string }[]; holdedContacts: string[] };
  await expect.poll(async () => (await detail()).invoices.length, { timeout: 30_000 }).toBe(1);
  await admin.reload();
  await admin.getByRole('button', { name: /^Invoices/ }).click();
  const inv = (await detail()).invoices[0]!;
  const [download] = await Promise.all([admin.waitForEvent('download'), admin.getByRole('link', { name: `Download invoice ${inv.number}` }).click()]);
  expect(download.suggestedFilename()).toBe(`invoice-${inv.number}.pdf`);
  const pdf = await (await admin.request.get(`/api/admin/invoices/${client.orderId}.pdf`)).body();
  expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
  const { holdedContacts } = await detail();
  expect(holdedContacts).toHaveLength(1);
  await expect(admin.getByRole('link', { name: /Open in Holded/ })).toHaveAttribute('href', `https://app.holded.com/contacts/${holdedContacts[0]}`);

  // Email shows for a client (a paid order is a basis for service email); New quote opens with the email filled in.
  await expect(admin.getByRole('button', { name: `Email ${client.email}` })).toBeVisible();
  // Record unsubscribe: one confirm step, then the person is no longer emailable.
  await admin.getByRole('button', { name: 'Record unsubscribe' }).click();
  await admin.getByRole('button', { name: 'Cancel' }).click();
  await expect(admin.getByRole('button', { name: `Email ${client.email}` })).toBeVisible();
  await admin.getByRole('button', { name: 'Record unsubscribe' }).click();
  await admin.getByRole('button', { name: 'Confirm: record unsubscribe' }).click();
  await expect(admin.getByRole('button', { name: `Email ${client.email}` })).toHaveCount(0);
  await expect(admin.getByRole('button', { name: 'Record unsubscribe' })).toHaveCount(0);
  await admin.getByRole('button', { name: 'New quote' }).click();
  await expect(admin.getByLabel('Client email')).toHaveValue(client.email);
  await admin.keyboard.press('Escape');
  await expect(admin.locator('dialog.aqd')).toHaveCount(0);
});

test('an account without a paid order has no Email button but can have an unsubscribe recorded; an unknown id says so', async () => {
  const id = (await (await admin.request.get(`/api/admin/clients?filter=all&q=${encodeURIComponent(plain.email)}`)).json()).rows[0].userId as string;
  await admin.goto(`/admin/client?id=${id}`);
  await expect(admin.getByRole('heading', { name: plain.email })).toBeVisible();
  await expect(admin.getByRole('button', { name: /^Email / })).toHaveCount(0);
  await expect(admin.getByText('No consent')).toBeVisible();
  await expect(admin.getByRole('link', { name: /Open in Holded/ })).toHaveCount(0);
  // An unsubscribe that arrives by email is recorded whatever the state, unless already unsubscribed.
  await admin.getByRole('button', { name: 'Record unsubscribe' }).click();
  await admin.getByRole('button', { name: 'Confirm: record unsubscribe' }).click();
  await expect(admin.getByRole('button', { name: 'Record unsubscribe' })).toHaveCount(0);
  await expect(admin.getByText('Unsubscribed').first()).toBeVisible();
  await admin.goto('/admin/client?id=nobody');
  await expect(admin.getByRole('heading', { name: 'Client not found' })).toBeVisible();
});

test('the client page loads on a first `admin` live signal, with no reconnect before it (T13-m1)', async () => {
  // The stream request is held open, so no `hello` and no `reconnect` comes; the first signal is an `admin` event, which must start the page.
  const page = await adminCtx.newPage();
  await page.route('**/api/stream', () => undefined);
  await page.goto(`/admin/client?id=${client.userId}`);
  await expect(page.getByText('Loading the client.')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('datonum:live', { detail: { type: 'admin', change: 'order' } })));
  await expect(page.getByRole('heading', { name: client.company })).toBeVisible();
  await page.close();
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
    await admin.goto('/admin/clients');
    await expect(admin.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
    await expect(admin.getByTestId('client-row').first()).toBeVisible();
    expect(await noSideways(admin), `${v.name} list`).toBe(true);
    await admin.screenshot({ path: `test-results/admin-clients-${v.name}.png`, fullPage: true });
    await admin.goto(`/admin/client?id=${client.userId}`);
    await expect(admin.getByRole('heading', { name: client.company })).toBeVisible();
    await expect(admin.getByTestId('client-order')).toBeVisible();
    expect(await noSideways(admin), `${v.name} client`).toBe(true);
    await admin.screenshot({ path: `test-results/admin-client-${v.name}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});
