import { createHmac } from 'node:crypto';
import { expect, test, type Page, type BrowserContext } from '@playwright/test';

// Plan 4, Task 12 against the Node API bundle: the lead email dialog on the Scans page. A consenting visitor's row has an Email
// button; the dialog shows the prefilled draft, sends it, and the last-mail hook shows the subject and the unsubscribe line. A second
// send within 24 h asks "Send again?". After the visitor unsubscribes the Email button is gone without a reload (PF4-3).
// ADMIN_EMAILS (scripts/e2e-api.mjs) lists leademail-admin@acme-e2e.io for this file only.
const ADMIN = 'leademail-admin@acme-e2e.io';
const PEPPER = 'e2e-pepper';
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
const BOX = 'Email me tips and offers about my workflows. You can unsubscribe at any time.';
test.describe.configure({ mode: 'serial' });

let adminCtx: BrowserContext;
let admin: Page;

test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await admin.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': '198.63.1.1' } }));
  await admin.goto('/sign-in');
  await admin.getByLabel('Work email').fill(ADMIN);
  await admin.getByRole('button', { name: 'Email me a code' }).click();
  await expect(admin.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await admin.request.get(`/api/test/last-code?email=${encodeURIComponent(ADMIN)}`)).json();
  for (let i = 0; i < 6; i++) await admin.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(admin).toHaveURL(/\/account$/);
});
test.afterAll(async () => {
  await adminCtx?.close();
});

test('the admin emails a consenting lead from the Scans row; a repeat asks first; an unsubscribe removes the button', async ({ browser }) => {
  const email = `leadmail-${Date.now()}@acme.io`;
  const visitor = await browser.newContext();
  const page = await visitor.newPage();
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': '198.63.7.9' } }));
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill(email);
  await page.getByLabel(BOX).check();
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);

  await admin.goto('/admin/scans');
  const row = admin.getByTestId('scan-row').filter({ hasText: email });
  await row.getByRole('button', { name: `Email ${email}` }).click();
  const dlg = admin.getByRole('dialog', { name: `Email ${email}` });
  await expect(dlg.locator('[data-focus-key=to]')).toHaveValue(email);
  // Styled like the refund and quote dialogs (batch 4, item 2): the shared dialog rules load on every admin page, not only
  // Orders. Unstyled, the browser draws a border, square corners and a grey close button.
  const look = await dlg.evaluate((d) => {
    const cs = getComputedStyle(d);
    const x = getComputedStyle(d.querySelector('.odlg-x')!);
    const probe = document.createElement('div');
    probe.style.background = 'var(--sf)';
    document.body.append(probe);
    const sf = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return { border: cs.borderTopWidth, radius: cs.borderTopLeftRadius, bg: cs.backgroundColor, sf, xBorder: x.borderTopWidth, xRing: x.boxShadow };
  });
  expect(look.border).toBe('0px');
  expect(look.radius).not.toBe('0px');
  expect(look.bg).toBe(look.sf);
  // The close button is a square secondary button (batch 4, item 9), not the browser's grey button.
  expect(look.xBorder).toBe('0px');
  expect(look.xRing).toMatch(/0px 0px 0px 1px/);
  await expect(dlg.locator('.btn.bp')).toHaveCount(1);
  await expect(dlg.locator('[data-focus-key=subject]')).toHaveValue(/places? to cut the AI bill/);
  await expect(dlg.locator('[data-focus-key=text]')).not.toHaveValue(/\{\w+\}/);
  await expect(dlg.getByTestId('lead-missing')).toContainText('no saving estimate for this workflow');
  await expect(dlg.getByText('An unsubscribe link is added at the end.')).toBeVisible();
  await dlg.locator('[data-focus-key=subject]').fill('Your scan, in short');
  await dlg.getByRole('button', { name: 'Send', exact: true }).click();
  await expect(dlg.getByTestId('lead-sent')).toBeVisible();
  const mail = await (await admin.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`)).json();
  expect(mail.subject).toBe('Your scan, in short');
  expect(mail.text).toContain('Unsubscribe: ');
  expect(mail.headers['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  expect(mail.from).toBe('Datonum <hello@datonum.com>');
  await dlg.getByRole('button', { name: 'Close', exact: true }).last().click();

  // A second send within 24 hours asks first.
  await row.getByRole('button', { name: `Email ${email}` }).click();
  await admin.getByRole('dialog').getByRole('button', { name: 'Send', exact: true }).click();
  await expect(admin.getByTestId('lead-confirm')).toContainText('You emailed them on');
  await admin.getByRole('button', { name: 'Send again' }).click();
  await expect(admin.getByTestId('lead-sent')).toBeVisible();
  await admin.getByRole('button', { name: 'Close', exact: true }).last().click();

  // The visitor unsubscribes: the button goes without a reload.
  const loadedAt = await admin.evaluate(() => performance.timeOrigin);
  const { id } = (await (await page.request.get('/api/me')).json()) as { id: string };
  await page.goto(`/unsubscribe?u=${id}&t=${createHmac('sha256', PEPPER).update(`unsubscribe:${id}`).digest('hex')}`);
  await page.getByRole('button', { name: 'Unsubscribe' }).click();
  await expect(page.getByText("You're unsubscribed.", { exact: false })).toBeVisible();
  await expect(row.getByRole('button')).toHaveCount(0);
  expect(await admin.evaluate(() => performance.timeOrigin)).toBe(loadedAt);
  await visitor.close();
});
