import { expect, test, type Page } from '@playwright/test';

// Email activity (batch 4, item 5; owner decision A1) against the Node API bundle: the profile toggle (off by default), the
// footer line and Brevo consent on the next email the person gets (a lead email from the back office), the /email-activity
// page from that footer link, and the back office's "Email activity" line, which follows without a reload.
// ADMIN_EMAILS (scripts/e2e-api.mjs) lists activity-admin@acme-e2e.io for this file only.
const ADMIN = 'activity-admin@acme-e2e.io';
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
const BOX = 'Email me tips and offers about my workflows. You can unsubscribe at any time.';
const TITLE = 'Email activity';
const TEXT = "Let us see when you open our emails and which links you click. We use this to make our emails more useful. It's off until you turn it on. You can turn it off at any time.";
const FOOTER = 'We can see when you open this email and which links you click. Stop this:';
const DONE = 'Done. We no longer see when you open our emails or click their links. To turn it back on, use Profile in your account.';
const BAD = "This link doesn't work. It may be old or cut short. Sign in and turn off Email activity in your profile instead.";
test.describe.configure({ mode: 'serial' });

async function signInAs(page: Page, email: string, ip: string) {
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

test('the toggle is off by default; on, the next email carries the footer and Brevo consent; the link turns it off', async ({ browser }) => {
  const email = `activity-${Date.now()}@acme.io`;
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': '198.63.9.3' } }));
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
  // A scan with the marketing box ticked: the admin may send this person a lead email.
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel(BOX).check();
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  // The report email went out before any consent: anonymous for Brevo, no footer.
  const report = await (await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`)).json();
  expect(report.activity).toEqual({ [email]: false });
  expect(report.text).not.toContain(FOOTER);

  await page.goto('/account/profile');
  const toggle = page.getByLabel(new RegExp(TITLE));
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText(TEXT)).toBeVisible();
  // It sits under "Tips and offers".
  const order = await page.locator('label.tog b').allTextContents();
  expect(order.indexOf(TITLE)).toBe(order.indexOf('Tips and offers') + 1);
  await toggle.check();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.reload();
  await expect(page.getByLabel(new RegExp(TITLE))).toBeChecked();

  // The back office shows it on, then off without a reload when the person stops it.
  const adminCtx = await browser.newContext();
  const admin = await adminCtx.newPage();
  await signInAs(admin, ADMIN, '198.63.9.4');
  const { id } = (await (await page.request.get('/api/me')).json()) as { id: string };
  await admin.goto(`/admin/client?id=${id}`);
  const fact = admin.locator('[data-fact=activity]');
  await expect(fact).toContainText('Email activity');
  await expect(fact).toContainText(/on since \d{1,2} \w{3} \d{4}/);
  const loadedAt = await admin.evaluate(() => performance.timeOrigin);

  // The next email to this person: a lead email from the client page's Email button.
  await admin.getByRole('button', { name: `Email ${email}` }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(admin.getByTestId('lead-sent')).toBeVisible();
  await admin.getByRole('button', { name: 'Close', exact: true }).last().click();
  const mail = await (await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`)).json();
  expect(mail.activity).toEqual({ [email]: true });
  const lines = (mail.text as string).trimEnd().split('\n');
  expect(lines.at(-1)).toMatch(new RegExp(`^${FOOTER} http\\S+/email-activity\\?u=${id}&t=[0-9a-f]{64}$`));
  // After the marketing footer.
  expect((mail.text as string).indexOf(FOOTER)).toBeGreaterThan((mail.text as string).indexOf('Unsubscribe: '));
  const link = new URL(lines.at(-1)!.slice(FOOTER.length + 1));

  // The footer link: nothing happens until the button.
  const posts: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/marketing/')) posts.push(r.method()); });
  await page.goto(link.pathname + link.search);
  await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
  await expect(page.getByRole('heading', { name: 'Stop email activity tracking' })).toBeVisible();
  await expect(page.getByText("Click the button to stop us seeing when you open our emails or click their links. You'll still get the same emails.")).toBeVisible();
  await page.waitForLoadState('networkidle');
  expect(posts).toEqual([]);
  await page.getByRole('button', { name: 'Stop tracking' }).click();
  await expect(page.getByText(DONE)).toBeVisible();
  await expect(page.getByText(DONE)).toBeFocused();
  expect(posts).toEqual(['POST']);
  await expect(fact).toContainText('off');
  expect(await admin.evaluate(() => performance.timeOrigin)).toBe(loadedAt);
  await page.goto('/account/profile');
  await expect(page.getByLabel(new RegExp(TITLE))).not.toBeChecked();
  await adminCtx.close();
  await visitor.close();
});

test('email activity page: a cut-short link says so without a request; a wrong token says so after the button', async ({ page }) => {
  const posts: string[] = [];
  page.on('request', (r) => { if (r.url().includes('/api/marketing/')) posts.push(r.method()); });
  await page.goto('/email-activity?u=abc&t=12');
  await expect(page.getByText(BAD)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop tracking' })).toBeHidden();
  expect(posts).toEqual([]);
  await page.goto(`/email-activity?u=abc&t=${'0'.repeat(64)}`);
  await page.getByRole('button', { name: 'Stop tracking' }).click();
  await expect(page.getByText(BAD)).toBeVisible();
  await expect(page.getByText(BAD)).toBeFocused();
});
