import { expect, test, type BrowserContext, type Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 4, Task 14 against the Node API bundle and the GitHub dispatch stub: the back office's Settings page (board Backoffice,
// "settings", without the Volume discount block). A price change saves, is live on GET /api/settings and in the next order quote,
// starts one site update (the stub records the dispatch) and says so; a refused dispatch shows the error and "Try again" sends it
// again; an invalid value shows its message under the field and saves nothing; a guarantee change shows the Terms notice; another
// tab's save reloads a clean form and only offers "Reload" to a form with edits; the lead email preview is labelled Example; an
// idle page sends nothing but the stream; both themes and 390 px. ADMIN_EMAILS (scripts/e2e-api.mjs) lists
// settings-admin@acme-e2e.io for this file only; E2E_STUB_PORT (playwright.portal.config.ts) lets the spec reach the stub.
const ADMIN = 'settings-admin@acme-e2e.io';
const GITHUB = 'http://127.0.0.1:8789/github/__calls';
let counter = 0;
test.describe.configure({ mode: 'serial' });

async function signIn(page: Page, email: string, back: RegExp = /\/account$/): Promise<void> {
  counter += 1;
  const ip = `198.64.${counter % 250}.${(counter * 13) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  if (!/\/sign-in/.test(page.url())) await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(back);
}

let adminCtx: BrowserContext;
let admin: Page;
let clientCtx: BrowserContext;
let client: Page;
let workflowId = '';
const noSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
const github = async (page: Page) => ((await (await page.request.get(GITHUB)).json()) as { calls: { path: string; body: unknown }[] }).calls;
const setGithub = (page: Page, status: number) => page.request.post(GITHUB, { data: { status } });
const publicPrice = async (size: string) => ((await (await admin.request.get('/api/settings')).json()) as { prices: Record<string, { USD: number }> }).prices[size]!.USD;
const adminSettings = async () => (await (await admin.request.get('/api/admin/settings')).json()) as { settings: { version: number; prices: Record<string, { USD: number; EUR: number | null; GBP: number | null }>; marketing: { senderName: string } & Record<string, string> } & Record<string, unknown>; savedBy: string | null };
const field = (page: Page, label: string) => page.getByLabel(label, { exact: true });

test.beforeAll(async ({ browser }) => {
  adminCtx = await browser.newContext();
  admin = await adminCtx.newPage();
  await admin.goto('/admin/settings');
  await expect(admin).toHaveURL(/\/sign-in\?return=%2Fadmin%2Fsettings$/);
  await signIn(admin, ADMIN, /\/admin\/settings$/);
  // A client with billing and one saved workflow, to ask the order quote of.
  clientCtx = await browser.newContext();
  client = await clientCtx.newPage();
  await signIn(client, `asettings${++counter}-${Date.now()}@acme.io`);
  const hdr = { Origin: new URL(client.url()).origin };
  expect((await client.request.put('/api/billing', { headers: hdr, data: { companyName: 'Quokka Labs', billingEmail: 'ap@quokka.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' } })).status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-1-before.json', 'utf8'));
  workflow.id = `wf-settings-${counter}`;
  const saved = await client.request.post('/api/workflows', { headers: hdr, data: { items: [{ fileName: 'triage-bot.json', workflow }], source: 'upload' } });
  workflowId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
});
test.afterAll(async () => {
  // Later specs expect the shipped values: put back what these tests changed.
  if (admin && !admin.isClosed()) {
    const cur = (await adminSettings()).settings;
    const { version: _v, savedAt: _s, termsVersion: _t, termsUpdatedAt: _u, ...input } = cur;
    const fix = structuredClone(input) as Record<string, any>;
    fix.prices.S.USD = 199;
    fix.prices.M.USD = 690;
    fix.marketing.senderName = 'Datonum';
    await admin.request.put('/api/admin/settings', { headers: { Origin: new URL(admin.url()).origin }, data: { ...fix, baseVersion: cur.version } });
  }
  await setGithub(admin, 204).catch(() => undefined);
  await adminCtx?.close();
  await clientCtx?.close();
});

const quote = async () => {
  const r = await client.request.post('/api/orders/quote', { headers: { Origin: new URL(client.url()).origin }, data: { workflowIds: [workflowId], currency: 'USD' } });
  expect(r.status()).toBe(200);
  return ((await r.json()) as { lines: { size: string; unitMinor: number }[] }).lines[0]!;
};

test('the form loads with the saved values, the sections of the board and no Volume discount; an idle page sends nothing but the stream', async () => {
  const seen: string[] = [];
  admin.on('request', (r) => {
    const u = new URL(r.url());
    if (u.pathname.startsWith('/api/')) seen.push(`${r.method()} ${u.pathname}`);
  });
  await admin.goto('/admin/settings');
  await expect(admin.getByTestId('settings-version')).toBeVisible();
  for (const h of ['Prices by size', 'Size limits', 'Delivery', 'Guarantee', 'Input limits', 'Emails']) await expect(admin.getByRole('heading', { name: h, level: 2 })).toBeVisible();
  await expect(admin.getByText('Volume discount')).toHaveCount(0);
  const s = (await adminSettings()).settings;
  await expect(field(admin, 'S price in USD')).toHaveValue(String(s.prices.S!.USD));
  await expect(field(admin, 'S price in EUR')).toHaveValue(String(s.prices.S!.EUR ?? ''));
  await expect(field(admin, 'S price in GBP')).toHaveAttribute('placeholder', 'Not offered');
  // Minor 9: an empty EUR or GBP price withdraws the currency for every size; the hint says so and describes those fields.
  await expect(admin.getByTestId('currency-hint')).toHaveText('Leave empty to stop offering this currency. An empty price for any size turns the currency off everywhere.');
  for (const label of ['S price in EUR', 'L price in GBP']) await expect(field(admin, label)).toHaveAccessibleDescription('Leave empty to stop offering this currency. An empty price for any size turns the currency off everywhere.');
  await expect(field(admin, 'S price in USD')).not.toHaveAttribute('aria-describedby');
  await expect(field(admin, 'Guarantee days to pay back the price')).toHaveValue('90');
  await expect(field(admin, 'Most MB per uploaded file, 1 to 8')).toHaveValue('8');
  await expect(admin.getByRole('button', { name: 'Save settings' })).toHaveAttribute('aria-disabled', 'true');
  await admin.waitForLoadState('networkidle');
  const n = seen.length;
  await admin.waitForTimeout(1_500);
  expect(seen.slice(n)).toEqual([]);
});

test('a price change: Save, live on /api/settings and in the next quote, one site update started and shown', async () => {
  await setGithub(admin, 204);
  const line = await quote();
  const was = line.unitMinor / 100;
  await admin.goto('/admin/settings');
  const box = field(admin, `${line.size} price in USD`);
  await expect(box).toHaveValue(String(was));
  await box.fill(String(was + 7));
  await expect(admin.getByRole('button', { name: 'Save settings' })).toHaveAttribute('aria-disabled', 'false');
  await expect(admin.getByTestId('lead-preview')).toContainText(line.size === 'M' ? `$${was + 7}` : 'Example'); // the M price feeds the preview
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();
  const after = await adminSettings();
  await expect(admin.getByTestId('settings-version')).toContainText(`Version ${after.settings.version} · saved`);
  await expect(admin.getByTestId('settings-version')).toContainText(`by ${ADMIN}`);
  expect(after.savedBy).toBe(ADMIN);
  await expect(admin.getByTestId('settings-site')).toContainText('Site update started');
  await expect(admin.getByRole('link', { name: 'See the runs' })).toHaveAttribute('href', 'https://github.com/ros-datonum/datonum_website/actions/workflows/website.yml');
  expect(await publicPrice(line.size)).toBe(was + 7);
  expect((await github(admin)).length).toBe(1);
  expect((await quote()).unitMinor).toBe((was + 7) * 100);
  await expect(admin.getByRole('button', { name: 'Save settings' })).toHaveAttribute('aria-disabled', 'true');
  // A reload shows the saved version.
  await admin.reload();
  await expect(field(admin, `${line.size} price in USD`)).toHaveValue(String(was + 7));
});

test('GitHub refuses the dispatch: the save stands, the error shows, Try again sends it once more', async () => {
  await setGithub(admin, 502);
  await admin.goto('/admin/settings');
  await field(admin, 'Sender name').fill('Datonum Team');
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();
  expect((await adminSettings()).settings.marketing.senderName).toBe('Datonum Team');
  const site = admin.getByTestId('settings-site');
  await expect(site).toContainText('the site update did not start: GitHub answered 502');
  await expect(site).not.toContainText('Site update started');
  expect(await github(admin)).toHaveLength(1);
  await setGithub(admin, 204); // clears the calls too
  await admin.getByRole('button', { name: 'Try again' }).click();
  await expect(site).toContainText('Site update started');
  await expect(admin.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  expect(await github(admin)).toHaveLength(1);
});

test('an invalid value shows its message under the field and saves nothing; the server messages show the same way', async () => {
  await setGithub(admin, 204);
  await admin.goto('/admin/settings');
  const before = (await adminSettings()).settings.version;
  const usd = field(admin, 'S price in USD');
  await usd.fill('0');
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByText('Whole number from 1 to 100,000.')).toBeVisible();
  await expect(usd).toHaveAttribute('aria-invalid', 'true');
  await expect(usd).toBeFocused();
  await expect(admin.getByRole('status').filter({ hasText: 'Check the marked fields.' })).toBeVisible();
  // Three limits out of order give one message for the row.
  await field(admin, 'M: most AI nodes').fill('1');
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByText('Whole numbers with S below M below L, each from 1 to 100.')).toBeVisible();
  // Typing in a field clears its message.
  await usd.fill('250');
  await expect(admin.getByText('Whole number from 1 to 100,000.')).toBeHidden();
  await expect(usd).not.toHaveAttribute('aria-invalid', 'true');
  expect((await adminSettings()).settings.version).toBe(before);
  expect(await github(admin)).toHaveLength(0);
  // A 400 from the server (the page's own check passes) lands under its field.
  await field(admin, 'M: most AI nodes').fill('6');
  await admin.route('**/api/admin/settings', (route) => (route.request().method() === 'PUT'
    ? route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: 'invalid_settings', fields: { 'guarantee.days': 'Whole number of days, 30 to 365.' } }) })
    : route.continue()));
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByText('Whole number of days, 30 to 365.')).toBeVisible();
  await expect(field(admin, 'Guarantee days to pay back the price')).toHaveAttribute('aria-invalid', 'true');
  await admin.unroute('**/api/admin/settings');
  await admin.getByRole('button', { name: 'Discard' }).click();
  await expect(usd).not.toHaveValue('250');
  await expect(admin.getByText('Whole number of days, 30 to 365.')).toBeHidden();
  expect((await adminSettings()).settings.version).toBe(before);
});

test('a change to a value the Terms print shows the Terms notice; Discard puts the saved values back', async () => {
  await admin.goto('/admin/settings');
  const notice = admin.getByText('This changes the Terms. New orders accept the new version.');
  await expect(notice).toBeHidden();
  const days = field(admin, 'Guarantee days to pay back the price');
  await days.fill('60');
  await expect(notice).toBeVisible();
  await days.fill('90');
  await expect(notice).toBeHidden();
  await field(admin, 'S delivery: most working days').fill('9');
  await expect(notice).toBeVisible(); // delivery days are in Terms 8
  await field(admin, 'S price in USD').fill('300');
  await admin.getByRole('button', { name: 'Discard' }).click();
  await expect(notice).toBeHidden();
  await expect(field(admin, 'S delivery: most working days')).toHaveValue('5');
  // A price alone does not touch the Terms.
  await field(admin, 'L price in USD').fill('2000');
  await expect(notice).toBeHidden();
  // Empty minimum spend = no guarantee on that size: that is a Terms change.
  await admin.getByRole('button', { name: 'Discard' }).click();
  await field(admin, 'S: minimum monthly model spend in US dollars').fill('');
  await expect(notice).toBeVisible();
  await admin.getByRole('button', { name: 'Discard' }).click();
});

test("another tab's save: a clean form updates by itself, a form with edits offers Reload", async () => {
  const other = await adminCtx.newPage();
  await admin.goto('/admin/settings');
  await expect(admin.getByTestId('settings-version')).toBeVisible();
  await other.goto('/admin/settings');
  await expect(field(other, 'Sender name')).toHaveValue('Datonum Team');
  await field(other, 'Sender name').fill('Datonum Desk');
  await other.getByRole('button', { name: 'Save settings' }).click();
  await expect(other.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();
  await expect(field(admin, 'Sender name')).toHaveValue('Datonum Desk');
  await expect(admin.getByTestId('settings-stale')).toHaveCount(0);

  await field(admin, 'Lead email subject').fill('My unsaved subject');
  await field(other, 'Sender name').fill('Datonum Team');
  await other.getByRole('button', { name: 'Save settings' }).click();
  await expect(other.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();
  await expect(admin.getByTestId('settings-stale')).toContainText('Settings changed in another tab');
  await expect(field(admin, 'Lead email subject')).toHaveValue('My unsaved subject'); // not replaced
  await admin.getByRole('button', { name: 'Reload' }).click();
  await expect(admin.getByTestId('settings-stale')).toHaveCount(0);
  await expect(field(admin, 'Lead email subject')).not.toHaveValue('My unsaved subject');
  await expect(field(admin, 'Sender name')).toHaveValue('Datonum Team');
  await other.close();
});

test("T14: a Save from a form another tab's save left behind is refused: the edits stay, nothing is overwritten, Reload is offered; Discard clears the notice", async () => {
  const behind = await adminCtx.newPage();
  // No stream in this tab, so it does not hear of the other tab's save before its own Save.
  await behind.route('**/api/stream', (route) => route.abort());
  await behind.goto('/admin/settings');
  await expect(field(behind, 'Sender name')).toHaveValue('Datonum Team');
  const before = (await adminSettings()).settings.version;

  await admin.goto('/admin/settings');
  await field(admin, 'Sender name').fill('Datonum Desk');
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();

  await field(behind, 'Lead email subject').fill('A subject from the old form');
  await behind.getByRole('button', { name: 'Save settings' }).click();
  await expect(behind.getByTestId('settings-stale')).toContainText('Settings changed in another tab');
  await expect(behind.getByRole('button', { name: 'Reload' })).toBeVisible();
  await expect(field(behind, 'Lead email subject')).toHaveValue('A subject from the old form');
  await expect(behind.getByRole('status').filter({ hasText: /^Saved as version/ })).toHaveCount(0);
  const live = (await adminSettings()).settings;
  expect(live.version).toBe(before + 1);
  expect(live.marketing.senderName).toBe('Datonum Desk');
  expect(live.marketing.subject).not.toBe('A subject from the old form');

  // Discard drops the edits, loads the newer version and the notice goes.
  await behind.getByRole('button', { name: 'Discard' }).click();
  await expect(behind.getByTestId('settings-stale')).toHaveCount(0);
  await expect(field(behind, 'Sender name')).toHaveValue('Datonum Desk');
  await expect(field(behind, 'Lead email subject')).not.toHaveValue('A subject from the old form');
  // Now current, it saves.
  await field(behind, 'Sender name').fill('Datonum Team');
  await behind.getByRole('button', { name: 'Save settings' }).click();
  await expect(behind.getByRole('status').filter({ hasText: /^Saved as version \d+\.$/ })).toBeVisible();
  expect((await adminSettings()).settings.marketing.senderName).toBe('Datonum Team');
  await behind.close();
});

test('the lead email: variables listed, the preview is labelled Example and follows the text', async () => {
  await admin.goto('/admin/settings');
  const preview = admin.getByTestId('lead-preview');
  await expect(preview.getByText('Example', { exact: true })).toBeVisible();
  await expect(admin.getByText('{firstName}')).toBeVisible();
  await expect(admin.getByText('{savingPerMonth}')).toBeVisible();
  await expect(preview).toContainText('Hi Alex,');
  await expect(preview).not.toContainText('{');
  await field(admin, 'Lead email subject').fill('Your {workflow}: {hotspots}');
  await expect(preview).toContainText('Your Support triage: 3 places');
  await field(admin, 'Lead email subject').fill('Hello {nope}');
  await admin.getByRole('button', { name: 'Save settings' }).click();
  await expect(admin.getByText('Unknown variable {nope}.')).toBeVisible();
  await admin.getByRole('button', { name: 'Discard' }).click();
});

test('both themes and 390 px: no sideways scroll, no errors; Save is the only primary button', async () => {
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
    await admin.goto('/admin/settings');
    await expect(admin.locator('html')).toHaveClass(new RegExp(`t-${v.theme}`));
    await expect(admin.getByTestId('settings-version')).toBeVisible();
    await field(admin, 'S price in USD').fill('0'); // an error and a Terms notice in the shot
    await field(admin, 'Guarantee days to pay back the price').fill('60');
    await admin.getByRole('button', { name: 'Save settings' }).click();
    await expect(admin.getByText('Whole number from 1 to 100,000.')).toBeVisible();
    expect(await noSideways(admin), `${v.name}`).toBe(true);
    expect(await admin.locator('admin-settings .bp').count()).toBe(1);
    await admin.screenshot({ path: `test-results/admin-settings-${v.name}.png`, fullPage: true });
  }
  expect(errors).toEqual([]);
});
