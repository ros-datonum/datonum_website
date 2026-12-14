import { createHmac } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';

// Marketing consent and unsubscribe (plan 4, Task 11) against the Node API bundle: the box on the scan's email step and on the
// sign-in page, as the profile's "Tips and offers" toggle shows it, and the /unsubscribe page (PF4-3: the client side; the
// admin Scans row is Task 10's and Task 12's). The unsubscribe link is built here as the API builds it (e2e CODE_PEPPER).
const PEPPER = 'e2e-pepper';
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
