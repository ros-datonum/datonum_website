import { expect, test, type Browser, type BrowserContext, type Page, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 4, Task 8 against the Node API bundle: the back office's Orders page (board Backoffice, "orders"). A paid order shows
// under "Needs me" once the client's inputs arrive (stream, no reload); the admin works it through the panel (In progress, both
// deliverables, testing, Delivered) and the client's portal follows; an API error shows inline; the reminder and a new custom
// quote reach the client (last-mail); /admin?order=<id> opens the panel; an idle page sends nothing but the stream; both themes
// and 390 px. ADMIN_EMAILS (scripts/e2e-api.mjs) lists orders-admin@acme-e2e.io for this file only (the code request is
// rate-limited per address): one admin browser context serves every test.
const ADMIN = 'orders-admin@acme-e2e.io';
let counter = 0;
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, email: string, back: RegExp = /\/account$/): Promise<void> {
  counter += 1;
  const ip = `198.61.${counter % 250}.${(counter * 13) % 250 + 1}`;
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

/** A signed-in client (own context) with billing, one saved workflow and a paid order (data_requested). */
async function paidOrder(browser: Browser) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const email = `aorders${++counter}-${Date.now()}@acme.io`;
  await signIn(page, email);
  const hdr = { Origin: origin(page) };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: `Kite Labs ${counter}`, billingEmail: 'ap@kite.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-ao-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'triage-bot.json', workflow }], source: 'upload' } });
  const id = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', { headers: hdr, data: { workflowIds: [id], currency: 'USD', acceptTerms: true } });
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: hdr, data: {} });
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(((await co.json()) as { url: string }).url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  expect((await page.request.post('/api/test/stripe-event', { headers: hdr, data: { type: 'checkout.session.completed', sessionId: m[2] } })).status()).toBe(200);
  const uploadInputs = async () => {
    const res = await page.request.post(`/api/orders/${orderId}/inputs`, {
      headers: hdr, multipart: { confirmNoPersonalData: 'true', file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[{"a":1},{"a":2}]') } },
    });
    expect(res.status()).toBe(200);
  };
  return { ctx, page, email, orderId, number: 0, uploadInputs };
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

function watch(page: Page) {
  const seen: Request[] = [];
  const errors: string[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  page.on('pageerror', (e) => errors.push(e.message));
  return { seen, errors, paths: () => seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}${new URL(r.url()).search}`) };
}
const lastMail = (page: Page, email: string) => async () => {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? ((await res.json()) as { subject: string; text: string }) : null;
};
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const panel = (page: Page) => page.getByTestId('order-panel');
const row = (page: Page, orderId: string) => page.locator(`tr[data-row="${orderId}"]`);

test('inputs in → Needs me without reload; the panel takes it to In progress, both deliverables, testing, Delivered; the client sees Delivered', async ({ browser }) => {
  const w = watch(admin);
  await admin.goto('/admin');
  await expect(admin.getByRole('heading', { level: 1, name: 'Orders' })).toBeVisible();
  await admin.getByRole('button', { name: /^Needs me/ }).click();
  await expect(admin.getByRole('button', { name: /^Needs me/ })).toHaveAttribute('aria-pressed', 'true');
  await admin.evaluate(() => ((window as unknown as { __doc: boolean }).__doc = true));

  const c = await paidOrder(browser);
  await c.page.goto('/account/orders');
  const card = c.page.locator(`#order-${c.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
  // Paid, waiting for inputs: not yet the admin's turn.
  await expect(row(admin, c.orderId)).toHaveCount(0);
  await c.uploadInputs();
  await expect(row(admin, c.orderId)).toBeVisible();
  await expect(row(admin, c.orderId)).toContainText('Inputs in, work not started');
  expect(await admin.evaluate(() => (window as unknown as { __doc?: boolean }).__doc)).toBe(true);

  // The panel: header, client, workflow with size and hotspots, payment, terms label.
  await row(admin, c.orderId).getByRole('button', { name: /^Open order/ }).click();
  await expect(admin).toHaveURL(new RegExp(`\\?order=${c.orderId}$`));
  const p = panel(admin);
  await expect(p.getByRole('heading', { level: 2 })).toHaveText(/^Kite Labs/);
  await expect(p).toContainText(c.email);
  await expect(p).toContainText('triage-bot.json');
  await expect(p).toContainText(/Size M · \d+ hotspots/);
  await expect(p.getByTestId('terms')).toHaveText(/^Terms version \d+/);
  await expect(p).toContainText(/\$690(\.00)? · Stripe/);
  // The saved export behind the line, with its admin download (board: "Workflow export · Uploaded … · keys removed").
  const exp = p.getByTestId('workflow-export');
  await expect(exp).toContainText('Workflow export');
  await expect(exp).toContainText(/Uploaded \d+ \w+ \d{4} · keys removed/);
  const href = (await exp.getByRole('link', { name: 'triage-bot.json' }).getAttribute('href'))!;
  expect(href).toMatch(new RegExp(`/api/admin/orders/${c.orderId}/workflows/`));
  const dl = await admin.request.get(href);
  expect(dl.status()).toBe(200);
  expect(Array.isArray(((await dl.json()) as { nodes?: unknown }).nodes)).toBe(true);
  await expect(p.getByRole('link', { name: 'in.json' })).toHaveAttribute('href', new RegExp(`/api/admin/orders/${c.orderId}/files/`));
  await expect(p.getByRole('button', { name: 'Send a reminder' })).toHaveCount(0);
  await expect(p.getByRole('button', { name: 'Refund order' })).toBeVisible();

  await p.getByRole('button', { name: 'Move to In progress' }).click();
  await expect(p.getByTestId('msg-status')).toHaveText('Moved to In progress.');
  await expect(p.locator('.ao-rs.cur')).toContainText('In progress');
  await expect(card.getByTestId('order-status')).toHaveText('In progress');
  // It left Needs me (the row's own event).
  await expect(row(admin, c.orderId)).toHaveCount(0);

  // Delivering without the files: the API's code, worded, inline.
  await p.getByRole('button', { name: 'Move to Delivered' }).click();
  await expect(p.getByTestId('msg-status')).toHaveText('Upload the fixed workflow and the report first.');
  await expect(p.getByRole('button', { name: 'Move to Delivered' })).toBeFocused();

  for (const [label, file] of [
    ['Upload fixed workflow (.json)', { name: 'triage-bot.fixed.json', mimeType: 'application/json', buffer: Buffer.from('{"nodes":[],"connections":{}}') }],
    ['Upload report (.pdf)', { name: 'report.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% report\n%%EOF\n') }],
  ] as const) {
    const chooser = admin.waitForEvent('filechooser');
    await p.getByRole('button', { name: label }).click();
    await (await chooser).setFiles(file);
    await expect(p.getByRole('link', { name: file.name })).toBeVisible();
  }
  await expect(p.getByRole('button', { name: 'Replace report (.pdf)' })).toBeVisible();

  const testing = p.locator('form[data-form="testing"]');
  await testing.getByLabel('Tested on (inputs)').fill('16');
  await testing.getByLabel('Same results on').fill('16');
  await testing.getByRole('button', { name: 'Save' }).click();
  await expect(p.getByTestId('msg-testing')).toHaveText('Saved.');
  await expect(testing.getByLabel('Tested on (inputs)')).toHaveValue('16');

  await p.getByRole('button', { name: 'Move to Delivered' }).click();
  await expect(p.getByTestId('msg-status')).toHaveText('Moved to Delivered.');
  await expect(p.locator('.ao-rs.cur')).toContainText('Delivered');
  await expect(card.getByTestId('order-status')).toHaveText('Delivered');
  await expect(card.getByTestId('delivered')).toContainText('Tested on 16');

  // A typed note survives an event that redraws the panel, until saved.
  const note = p.getByLabel('Internal notes');
  await note.fill('Client asked to keep the Slack message format.');
  await p.locator('form[data-form="patch"]').getByRole('button', { name: 'Save' }).click();
  await expect(p.getByTestId('msg-patch')).toHaveText('Saved.');
  await expect(note).toHaveValue('Client asked to keep the Slack message format.');
  expect(w.errors).toEqual([]);
  await c.ctx.close();
});

test('/admin?order= with no id: the list, no panel, no page error', async () => {
  const w = watch(admin);
  await admin.goto('/admin?order=');
  await expect(admin.getByRole('heading', { level: 1, name: 'Orders' })).toBeVisible();
  await expect(admin.getByRole('button', { name: /^Needs me/ })).toBeVisible();
  await expect(panel(admin)).toBeHidden();
  expect(w.errors).toEqual([]);
});

test('the reminder from a deep-linked panel reaches the client; a new quote from the dialog reaches the client too', async ({ browser }) => {
  const c = await paidOrder(browser);
  await admin.goto(`/admin?order=${c.orderId}`);
  const p = panel(admin);
  await expect(p).toBeVisible();
  await expect(p).toContainText(c.email);
  await expect(p).toContainText('not uploaded yet');
  await p.getByRole('button', { name: 'Send a reminder' }).click();
  await expect(p.getByTestId('msg-reminder')).toHaveText('Reminder queued.');
  await expect.poll(async () => (await lastMail(admin, c.email)())?.subject, { timeout: 15_000 }).toBe('Reminder: we’re waiting for your inputs');
  await p.getByRole('button', { name: 'Close the order' }).click();
  await expect(p).toBeHidden();
  await expect(admin).toHaveURL(/\/admin$/);

  await admin.getByRole('button', { name: 'New quote' }).click();
  const dlg = admin.getByRole('dialog', { name: 'New quote' });
  await expect(dlg).toBeVisible();
  await dlg.getByRole('button', { name: 'Send quote' }).click();
  await expect(dlg.getByText('Check the marked fields.')).toBeVisible();
  await expect(dlg.getByLabel('Client email')).toHaveAttribute('aria-invalid', 'true');
  await dlg.getByLabel('Client email').fill(c.email);
  await dlg.getByLabel('Title').fill('Twelve workflows, one fix pass');
  await dlg.getByLabel('Workflows').fill('12');
  await dlg.getByLabel('AI nodes').fill('40');
  await dlg.getByLabel('Amount, ex. VAT').fill('2,400');
  await dlg.getByLabel('Working days to deliver').fill('20');
  await dlg.getByRole('button', { name: 'Send quote' }).click();
  await expect(dlg).toBeHidden();
  await expect(admin.getByText(`Quote sent to ${c.email}.`)).toBeVisible();
  await expect(admin.getByRole('button', { name: 'New quote' })).toBeFocused();
  await expect.poll(async () => (await lastMail(admin, c.email)())?.subject, { timeout: 15_000 }).toBe('Your quote for a custom size');
  await c.page.goto('/account/orders');
  await expect(c.page.getByText('Twelve workflows, one fix pass')).toBeVisible();
  await c.ctx.close();
});

test('an idle Orders page sends nothing but the stream; the tab counts show; both themes and 390 px', async () => {
  const w = watch(admin);
  await admin.goto('/admin');
  await expect(admin.getByTestId('order-row').first()).toBeVisible();
  await expect(admin.getByRole('button', { name: /^Active \d+/ })).toBeVisible();
  const nav = admin.getByRole('navigation', { name: 'Back office' });
  const active = (await admin.getByRole('button', { name: /^Active/ }).locator('.ao-n').textContent())!;
  await expect(nav.getByRole('link', { name: /^Orders/ }).locator('[data-count]')).toHaveText(active);
  const before = w.paths().length;
  await admin.waitForTimeout(2_500);
  expect(w.paths().slice(before), 'idle requests').toEqual([]);
  expect(w.paths().filter((x) => x.startsWith('GET /api/stream'))).toHaveLength(1);

  // Search (board: "Search client, order or file"): by order number with the tab; clearing the box shows the tab again.
  await admin.getByRole('button', { name: /^All/ }).click();
  await expect(admin.getByRole('button', { name: /^All/ })).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(() => admin.getByTestId('order-row').count()).toBeGreaterThan(1);
  const all = await admin.getByTestId('order-row').count();
  const first = admin.getByTestId('order-row').first();
  const num = (await first.getByRole('button', { name: /^Open order/ }).textContent())!.trim();
  const box = admin.getByRole('searchbox', { name: 'Search client, order or file' });
  await box.fill(num);
  await box.press('Enter');
  await expect(admin.getByTestId('order-row')).toHaveCount(1);
  await expect(admin.getByTestId('order-row')).toContainText(num);
  await box.fill('no-such-client-anywhere');
  await box.press('Enter');
  await expect(admin.getByText('No orders match the search.')).toBeVisible();
  await box.fill('');
  await expect(admin.getByTestId('order-row')).toHaveCount(all);

  for (const v of [
    { name: 'light-desktop', theme: 'light', viewport: { width: 1440, height: 1000 } },
    { name: 'dark-desktop', theme: 'dark', viewport: { width: 1440, height: 1000 } },
    { name: 'light-390px', theme: 'light', viewport: { width: 390, height: 844 } },
    { name: 'dark-390px', theme: 'dark', viewport: { width: 390, height: 844 } },
  ] as const) {
    await admin.setViewportSize(v.viewport);
    await admin.evaluate((t) => localStorage.setItem('theme', t), v.theme);
    await admin.goto('/admin');
    await expect(admin.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
    await admin.getByRole('button', { name: /^All/ }).click();
    await admin.getByTestId('order-row').first().getByRole('button', { name: /^Open order/ }).click();
    await expect(panel(admin).getByRole('heading', { level: 2 })).toBeVisible();
    expect(await noSideways(admin), v.name).toBe(true);
    await admin.screenshot({ path: `test-results/admin-orders-${v.name}.png`, fullPage: true });
  }
  await admin.getByRole('button', { name: 'New quote' }).click();
  expect(await noSideways(admin)).toBe(true);
  await admin.screenshot({ path: 'test-results/admin-quote-dark-390px.png' });
  await admin.keyboard.press('Escape');
  expect(w.errors).toEqual([]);
});
