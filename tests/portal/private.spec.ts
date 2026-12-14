import { expect, test, type APIRequestContext, type Page, type PlaywrightWorkerArgs, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { WITHDRAWAL_CONSENT } from '../../src/lib/orderView';

// Plan 3b, Task 5: an individual buys from the portal. The billing checkbox (business is the default), the order dialog's consent
// box and the quote row's two boxes, against the Node API bundle (playwright.portal.config.ts) and the Stripe stub.
let counter = 0;
const ADMIN = 'private-admin@acme-e2e.io';
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
const STRIPE_PAGE = /\/stripe\/pay\/cs_test_/;
const CONSENT_LABEL = WITHDRAWAL_CONSENT.text;

async function signedIn(page: Page): Promise<string> {
  counter += 1;
  const email = `private${counter}-${Date.now()}@acme.io`;
  const ip = `198.57.${counter % 250}.${(counter * 17) % 250 + 1}`;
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
const PRIVATE_BILLING = { kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle Mayor 1', city: 'Alicante', postcode: '03001' };

async function seed(page: Page, wfId: string): Promise<void> {
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-2-before.json', 'utf8'));
  workflow.id = wfId;
  const res = await page.request.post('/api/workflows', { headers: { Origin: origin(page) }, data: { items: [{ fileName: 'support-inbox.json', workflow }], source: 'upload' } });
  expect(res.status()).toBe(200);
}

let adminCtx: Promise<APIRequestContext> | null = null;
function adminSession(playwright: PlaywrightWorkerArgs['playwright']) {
  adminCtx ??= (async () => {
    const ctx = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
    const ip = '198.58.1.1';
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

test('private billing to paid order: the checkbox swaps the fields, the VAT line, both boxes gate Continue, the order is created with the consent', async ({ page }) => {
  await signedIn(page);
  await page.goto('/account/billing');
  const box = page.getByRole('checkbox', { name: 'I’m buying as an individual, not a business' });
  await expect(box).not.toBeChecked();
  await expect(page.getByLabel('Company name')).toBeVisible();
  await expect(page.getByLabel('Full name')).toHaveCount(0);

  // Business is the default; ticking swaps the fields (removed from the DOM), keeps the other typed values and the focus.
  await page.getByLabel('Company name').fill('Typed Co');
  await page.getByLabel('Billing email').fill('ana@example.com');
  await box.focus();
  await page.keyboard.press('Space');
  await expect(box).toBeChecked();
  await expect(box).toBeFocused();
  await expect(page.getByText('We invoice you by name. 21% Spanish VAT is added at checkout.')).toBeVisible();
  await expect(page.getByLabel('Company name')).toHaveCount(0);
  await expect(page.getByLabel('VAT or tax ID')).toHaveCount(0);
  await expect(page.getByLabel('Full name')).toHaveAttribute('autocomplete', 'name');
  await expect(page.getByLabel('Billing email')).toHaveValue('ana@example.com');
  // Back and forth: the company text typed before is still there.
  await page.keyboard.press('Space');
  await expect(box).not.toBeChecked();
  await expect(box).toBeFocused();
  await expect(page.getByLabel('Company name')).toHaveValue('Typed Co');
  await page.keyboard.press('Space');

  await page.getByLabel('Full name').fill('Ana López');
  await page.getByLabel('Country').selectOption('ES');
  await page.getByLabel('Address', { exact: true }).fill('Calle Mayor 1');
  await page.getByLabel('City').fill('Alicante');
  await page.getByLabel('Postcode').fill('03001');
  const put = page.waitForRequest((r) => r.method() === 'PUT' && new URL(r.url()).pathname === '/api/billing');
  await page.getByRole('button', { name: 'Save details' }).click();
  expect((await put).postDataJSON()).toEqual({ kind: 'private', fullName: 'Ana López', billingEmail: 'ana@example.com', country: 'ES', addressLine1: 'Calle Mayor 1', city: 'Alicante', postcode: '03001' });
  await expect(page.getByText('Saved.')).toBeVisible();
  await expect(page.getByText('21% Spanish VAT applies.', { exact: true })).toBeVisible();

  // A reload loads the saved row with the box ticked.
  await page.reload();
  await expect(page.getByRole('checkbox', { name: 'I’m buying as an individual, not a business' })).toBeChecked();
  await expect(page.getByLabel('Full name')).toHaveValue('Ana López');

  // The order dialog: invoiced by name, Terms only, a second box.
  await seed(page, 'wf-private');
  const sent: Request[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/orders') sent.push(r); });
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select support-inbox.json' }).check();
  await page.getByRole('button', { name: /Order 1 fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByText('Invoice to Ana López')).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Data Processing Agreement' })).toHaveCount(0);
  const terms = dialog.getByRole('checkbox', { name: 'I agree to the Terms.' });
  const consent = dialog.getByRole('checkbox', { name: CONSENT_LABEL });
  const go = dialog.getByRole('button', { name: 'Continue to payment' });
  await expect(go).toBeDisabled();
  await terms.check();
  await expect(go).toBeDisabled();
  await terms.uncheck();
  await consent.check();
  await expect(go).toBeDisabled();
  await terms.check();
  await expect(go).toBeEnabled();
  await go.click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.postDataJSON()).toMatchObject({ acceptTerms: true, withdrawalConsent: WITHDRAWAL_CONSENT.version });

  // The order is the individual's, in the API.
  const list = (await (await page.request.get('/api/orders')).json()) as { buyer: string; orders: { buyerKind: string; buyerName: string }[] };
  expect(list.buyer).toBe('private');
  expect(list.orders[0]).toMatchObject({ buyerKind: 'private', buyerName: 'Ana López' });
});

test('the order dialog is keyboard operable: Tab reaches both boxes and Continue, Space toggles', async ({ page }) => {
  await signedIn(page);
  expect((await page.request.put('/api/billing', { headers: { Origin: origin(page) }, data: PRIVATE_BILLING })).status()).toBe(200);
  await seed(page, 'wf-private-kb');
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select support-inbox.json' }).check();
  await page.getByRole('button', { name: /Order 1 fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  const terms = dialog.getByRole('checkbox', { name: 'I agree to the Terms.' });
  const consent = dialog.getByRole('checkbox', { name: CONSENT_LABEL });
  const go = dialog.getByRole('button', { name: 'Continue to payment' });
  await terms.focus();
  await page.keyboard.press('Space');
  await expect(terms).toBeChecked();
  await page.keyboard.press('Tab'); // the Terms link
  await page.keyboard.press('Tab');
  await expect(consent).toBeFocused();
  await page.keyboard.press('Space');
  await expect(consent).toBeChecked();
  await expect(go).toBeEnabled();
  for (let i = 0; i < 4 && !(await go.evaluate((el) => el === document.activeElement)); i++) await page.keyboard.press('Tab'); // Edit, Cancel, Continue
  await expect(go).toBeFocused();
});

test('private quote accept: the button waits for both boxes, then the accept carries the consent', async ({ page, playwright }) => {
  const email = await signedIn(page);
  expect((await page.request.put('/api/billing', { headers: { Origin: origin(page) }, data: PRIVATE_BILLING })).status()).toBe(200);
  await page.goto('/account/orders');
  const adm = await adminSession(playwright);
  const made = await adm.post('/api/admin/quotes', {
    data: { email, title: 'Custom fix for one workflow', workflows: 1, aiNodes: 4, amountMinor: 90000, currency: 'EUR', deliveryDays: 10, validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10) },
  });
  expect(made.status()).toBe(201);
  const { quoteId } = (await made.json()) as { quoteId: string };
  const row = page.locator(`#quote-${quoteId}`);
  await expect(row).toBeVisible();
  // QB16: the price with VAT for an individual, under the price ex. VAT (90000 + 21%).
  await expect(row.getByTestId('quote-gross')).toHaveText('€1,089 incl. 21% VAT');
  const terms = row.getByRole('checkbox', { name: 'I agree to the Terms.' });
  const consent = row.getByRole('checkbox', { name: CONSENT_LABEL });
  const accept = row.getByRole('button', { name: 'Accept and pay' });
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes(`/api/quotes/${quoteId}/accept`)) sent.push(r.postData() ?? ''); });
  // Playwright's click waits for an enabled button (it reads aria-disabled), so a press is an Enter on the focused button.
  const press = async () => { await accept.focus(); await page.keyboard.press('Enter'); };
  await expect(accept).toHaveAttribute('aria-disabled', 'true');
  await press();
  await terms.check();
  await expect(accept).toHaveAttribute('aria-disabled', 'true');
  await press();
  expect(sent).toEqual([]);
  await consent.check();
  await expect(accept).toHaveAttribute('aria-disabled', 'false');
  await accept.click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(sent.map((b) => JSON.parse(b))).toEqual([{ acceptTerms: true, withdrawalConsent: WITHDRAWAL_CONSENT.version, termsVersion: 0 }]);
});

// Final fix wave, item 3: the billing details became an individual's after the page read them (another tab). The order or the
// accept answers 400 withdrawal_consent_required; the page reads the billing again and shows the consent box, unticked boxes and
// the notice.
const BUSINESS_US = { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' };
const PRIVATE_US = { ...PRIVATE_BILLING, country: 'US', city: 'Town', postcode: '1000' };
const BILLING_CHANGED = 'Your billing details changed. Check the boxes below and try again.';

test('stale buyer in the order dialog: the consent box appears with the notice, the boxes start unticked', async ({ page }) => {
  await signedIn(page);
  const put = (data: object) => page.request.put('/api/billing', { headers: { Origin: origin(page) }, data });
  expect((await put(BUSINESS_US)).status()).toBe(200);
  await seed(page, 'wf-private-stale');
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select support-inbox.json' }).check();
  await page.getByRole('button', { name: /Order 1 fix/ }).click();
  const dialog = page.getByRole('dialog', { name: 'Order fix' });
  await expect(dialog.getByText('Invoice to Acme Automation Ltd')).toBeVisible();
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await expect(dialog.getByRole('checkbox', { name: CONSENT_LABEL })).toHaveCount(0);
  expect((await put(PRIVATE_US)).status()).toBe(200);
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(dialog.getByText(BILLING_CHANGED)).toBeVisible();
  await expect(dialog.getByText('Invoice to Ana López')).toBeVisible();
  const consent = dialog.getByRole('checkbox', { name: CONSENT_LABEL });
  const terms = dialog.getByRole('checkbox', { name: 'I agree to the Terms.' });
  await expect(consent).not.toBeChecked();
  await expect(terms).not.toBeChecked();
  const go = dialog.getByRole('button', { name: 'Continue to payment' });
  await expect(go).toBeDisabled();
  await terms.check();
  await consent.check();
  await go.click();
  await expect(page).toHaveURL(STRIPE_PAGE);
});

test('stale buyer on a quote row: the list is read again, the consent box appears with the notice', async ({ page, playwright }) => {
  const email = await signedIn(page);
  const put = (data: object) => page.request.put('/api/billing', { headers: { Origin: origin(page) }, data });
  expect((await put(BUSINESS_US)).status()).toBe(200);
  await page.goto('/account/orders');
  const adm = await adminSession(playwright);
  const made = await adm.post('/api/admin/quotes', {
    data: { email, title: 'Custom fix for one workflow', workflows: 1, aiNodes: 4, amountMinor: 90000, currency: 'USD', deliveryDays: 10, validUntil: new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10) },
  });
  expect(made.status()).toBe(201);
  const { quoteId } = (await made.json()) as { quoteId: string };
  const row = page.locator(`#quote-${quoteId}`);
  await expect(row).toBeVisible();
  await expect(row.getByTestId('quote-gross')).toHaveCount(0);
  await row.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  expect((await put(PRIVATE_US)).status()).toBe(200);
  await row.getByRole('button', { name: 'Accept and pay' }).click();
  await expect(row.getByText(BILLING_CHANGED)).toBeVisible();
  const consent = row.getByRole('checkbox', { name: CONSENT_LABEL });
  const terms = row.getByRole('checkbox', { name: 'I agree to the Terms.' });
  await expect(consent).not.toBeChecked();
  await expect(terms).not.toBeChecked();
  await expect(row.getByRole('button', { name: 'Accept and pay' })).toHaveAttribute('aria-disabled', 'true');
  // The individual's price with VAT shows now too (spanish-vat rule for an individual outside the EU, shipped).
  await expect(row.getByTestId('quote-gross')).toHaveText('$1,089 incl. 21% VAT');
  await terms.check();
  await consent.check();
  await row.getByRole('button', { name: 'Accept and pay' }).click();
  await expect(page).toHaveURL(STRIPE_PAGE);
});
