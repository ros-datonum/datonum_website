import { createHmac } from 'node:crypto';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

// Marketing consent and unsubscribe (plan 4, Task 11) against the Node API bundle: the box on the scan's email step and on the
// sign-in page, as the profile's "Tips and offers" toggle shows it, and the /unsubscribe page (PF4-3: the client side; the
// admin Scans row is Task 10's and Task 12's). The unsubscribe link is built here as the API builds it (e2e CODE_PEPPER).
const PEPPER = 'e2e-pepper';
// Its own admin address (scripts/e2e-api.mjs ADMIN_EMAILS): sign-in codes are rate limited per address.
const ADMIN = 'consent-admin@acme-e2e.io';
const BASE = `http://localhost:${process.env.E2E_PORT ?? 8788}`;
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
const BOX = 'Email me tips and offers about my workflows. You can unsubscribe at any time.';
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `consent${counter}-${Date.now()}@acme.io`, ip: `198.18.200.${(counter * 11) % 250 + 1}` };
};
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

async function asVisitor(page: Page, ip: string) {
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
}
async function typeCode(page: Page, email: string) {
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
}
async function scanAndAsk(page: Page, email: string, tick: boolean) {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill(email);
  const box = page.getByLabel(BOX);
  await expect(box).not.toBeChecked();
  if (tick) await box.check();
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
}
const tipsToggle = async (page: Page) => {
  await page.goto('/account/profile');
  await expect(page.getByRole('heading', { name: 'Your details' })).toBeVisible();
  return page.getByLabel(/Tips and offers/);
};
const unsubscribeLink = async (page: Page) => {
  const { id } = (await (await page.request.get('/api/me')).json()) as { id: string };
  return `/unsubscribe?u=${id}&t=${createHmac('sha256', PEPPER).update(`unsubscribe:${id}`).digest('hex')}`;
};

test('scan: the ticked box goes with the code; the new account shows Tips and offers on', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await scanAndAsk(page, email, true);
  // The provider links carry the choice too.
  await expect(page.getByRole('link', { name: 'Google' })).toHaveAttribute('href', /[?&]mc=1(&|$)/);
  const verify = page.waitForRequest((r) => r.url().endsWith('/api/auth/verify'));
  await typeCode(page, email);
  expect(JSON.parse((await verify).postData()!)).toMatchObject({ email, marketing: true });
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect(await tipsToggle(page)).toBeChecked();
});

test('scan: without the box the account has no consent and the provider links carry no mc', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await scanAndAsk(page, email, false);
  await expect(page.getByRole('link', { name: 'Google' })).not.toHaveAttribute('href', /mc=1/);
  await typeCode(page, email);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect(await tipsToggle(page)).not.toBeChecked();
});

test('sign-in page: the unticked box under the email field records consent for a new account', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await expect(page.getByLabel(BOX)).not.toBeChecked();
  await page.getByLabel(BOX).check();
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await typeCode(page, email);
  await expect(page).toHaveURL(/\/account$/);
  await expect(await tipsToggle(page)).toBeChecked();
});

test('sign-in page: the Google and Microsoft links carry mc=1 exactly while the box is ticked', async ({ page }) => {
  await page.goto('/sign-in?return=%2Faccount%2Forders');
  const google = page.getByRole('link', { name: 'Continue with Google' });
  const microsoft = page.getByRole('link', { name: 'Continue with Microsoft' });
  await expect(google).toHaveAttribute('href', '/api/auth/google/start?return=%2Faccount%2Forders');
  await page.getByLabel(BOX).check();
  await expect(google).toHaveAttribute('href', '/api/auth/google/start?return=%2Faccount%2Forders&mc=1');
  await expect(microsoft).toHaveAttribute('href', '/api/auth/microsoft/start?return=%2Faccount%2Forders&mc=1');
  await page.getByLabel(BOX).uncheck();
  await expect(google).toHaveAttribute('href', '/api/auth/google/start?return=%2Faccount%2Forders');
});

test('quote accept: the unticked opt-out box, ticked, goes with the accept and turns Tips and offers off', async ({ page, playwright }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel(BOX).check();
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  await typeCode(page, email);
  await expect(page).toHaveURL(/\/account$/);
  const hdr = { Origin: new URL(page.url()).origin };
  expect((await page.request.put('/api/billing', { headers: hdr, data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);

  const adm: APIRequestContext = await playwright.request.newContext({ baseURL: BASE, extraHTTPHeaders: { Origin: BASE } });
  const aip = '198.57.1.1';
  expect((await adm.post('/api/auth/code', { headers: { 'cf-connecting-ip': aip }, data: { email: ADMIN, purpose: 'sign-in' } })).status()).toBe(202);
  const { code } = await (await adm.get(`/api/test/last-code?email=${encodeURIComponent(ADMIN)}`)).json();
  expect((await adm.post('/api/auth/verify', { headers: { 'cf-connecting-ip': aip }, data: { email: ADMIN, code } })).status()).toBe(200);
  const validUntil = new Date(Date.now() + 14 * 86_400_000).toISOString().slice(0, 10);
  const made = await adm.post('/api/admin/quotes', { data: { email, title: 'Support stack', workflows: 14, aiNodes: 61, amountMinor: 450000, currency: 'USD', deliveryDays: 15, validUntil } });
  expect(made.status()).toBe(201);
  const { quoteId } = (await made.json()) as { quoteId: string };
  await adm.dispose();

  await page.goto('/account/orders');
  const row = page.locator(`#quote-${quoteId}`);
  const optOut = row.getByRole('checkbox', { name: "Don't email me tips and offers." });
  await expect(optOut).not.toBeChecked();
  await row.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  await optOut.check();
  const accepted = page.waitForRequest((r) => r.url().endsWith(`/api/quotes/${quoteId}/accept`));
  await row.getByRole('button', { name: 'Accept and pay' }).click();
  expect(JSON.parse((await accepted).postData()!)).toEqual({ acceptTerms: true, marketingOptOut: true, termsVersion: 0 });
  await expect(page).toHaveURL(/\/stripe\/pay\/cs_test_/);
  await expect(await tipsToggle(page)).not.toBeChecked();
});

test('unsubscribe page: nothing happens on load; the button opts out; the profile toggle is off', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await scanAndAsk(page, email, true);
  await typeCode(page, email);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  const link = await unsubscribeLink(page);

  const posts: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/marketing/')) posts.push(r.method()); });
  await page.goto(link);
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  await expect(page.getByRole('heading', { name: 'Unsubscribe from Datonum emails' })).toBeVisible();
  await expect(page.getByText("Click the button to stop tips and offers from us. You'll still get emails about your orders and your account.")).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(posts).toEqual([]);

  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  const done = page.getByText("You're unsubscribed. We won't send you tips or offers again. To change this, use Profile in your account.");
  await expect(done).toBeVisible();
  await expect(done).toBeFocused();
  await expect(page.getByRole('button', { name: 'Unsubscribe' })).toBeHidden();
  expect(posts).toEqual(['POST']);
  await expect(await tipsToggle(page)).not.toBeChecked();

  // The link still works (idempotent), and turning the toggle back on re-enables.
  await page.goto(link);
  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(done).toBeVisible();
  const toggle = await tipsToggle(page);
  await toggle.check();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.reload();
  await expect(page.getByLabel(/Tips and offers/)).toBeChecked();
});

test('unsubscribe page: a cut-short link says so without a request; a wrong token says so after the button', async ({ page }) => {
  const bad = "This link doesn't work. It may be old or cut short. Sign in and turn off Tips and offers in your profile instead.";
  const posts: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/marketing/')) posts.push(r.method()); });
  await page.goto('/unsubscribe?u=abc&t=12');
  await expect(page.getByText(bad)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unsubscribe' })).toBeHidden();
  expect(posts).toEqual([]);

  await page.goto(`/unsubscribe?u=abc&t=${'0'.repeat(64)}`);
  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page.getByText(bad)).toBeVisible();
  await expect(page.getByText(bad)).toBeFocused();
});
