import { expect, test, type Page } from '@playwright/test';

// The scan block against the real Worker (wrangler dev): code step, saving, the report email, a live session, the OAuth return.
// HubSpot is stubbed; the Worker, D1, R2 and the in-memory mailer are real.
const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
let counter = 0;
const unique = () => {
  counter += 1;
  return { email: `scan${counter}-${Date.now()}@acme.io`, ip: `198.51.100.${(counter % 250) + 1}` };
};

async function asVisitor(page: Page, ip: string) {
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.route(HS, (r) => r.fulfill({ status: 200, body: '{}' }));
}
async function lastCode(page: Page, email: string): Promise<string> {
  const res = await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`);
  expect(res.status()).toBe(200);
  return (await res.json()).code;
}
async function lastMail(page: Page, email: string): Promise<{ subject: string; text: string } | null> {
  const res = await page.request.get(`/api/test/last-mail?email=${encodeURIComponent(email)}`);
  return res.status() === 200 ? await res.json() : null;
}
const digit = (page: Page, n: number) => page.getByLabel(`Digit ${n}`);

async function upload(page: Page, ...files: string[]) {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', files.map((f) => `tests/fixtures/${f}`));
}
async function askForCode(page: Page, email: string) {
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
}

test('the code opens the report, saves the scan and sends the full report email', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect(page.getByText('Thanks. The full report is open below.')).toBeVisible();
  await expect.poll(async () => (await lastMail(page, email))?.subject).toBe('Full report: 3 cost hotspots in demo-1-before');
  const mail = (await lastMail(page, email))!;
  expect(mail.text).toMatch(/https?:\/\/[^\s]+\/account\/report\?id=[a-z2-7]+/);
  expect(mail.text).toContain('$690');
});

test('with a live session the scan block skips the email step', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);

  await upload(page, 'demo-3-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(1);
  await expect(page.getByLabel('Work email')).toHaveCount(0);
  await expect.poll(async () => (await lastMail(page, email))?.subject).toMatch(/^Full report: 1 cost hotspot in demo-3-before$/);
});

test('the same workflow uploaded again replaces the saved one', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  // Scan the same file again after "Scan other files": the session is live, so it saves at once and the Worker replaces the row.
  await page.getByRole('button', { name: 'Scan other files' }).click();
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/workflows') && r.request().method() === 'POST');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  const body = await (await saved).json();
  expect(body.saved).toHaveLength(1);
  expect(body.replaced).toEqual([body.saved[0].id]);
});

test('Google from the scan block: back on the home page the report is open and sessionStorage is empty', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  // The provider is not reachable here: sign in by code in the same browser context, as the provider's callback would,
  // and send the browser back to the marker URL the scan block asked for.
  const code = await lastCode(page, email);
  const verified = await page.request.post('/api/auth/verify', { headers: { origin: new URL(page.url()).origin }, data: { email, code } });
  expect(verified.status()).toBe(200);
  await page.route('**/api/auth/google/start*', (r) => r.fulfill({ status: 302, headers: { location: '/?scan=report' } }));
  await page.getByRole('link', { name: 'Google' }).click();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  expect(await page.evaluate(() => sessionStorage.getItem('datonum:pending-scan'))).toBeNull();
  expect(page.url()).not.toContain('scan=');
  await expect.poll(async () => (await lastMail(page, email))?.subject).toBe('Full report: 3 cost hotspots in demo-1-before');
});
