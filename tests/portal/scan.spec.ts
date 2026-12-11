import { readFileSync } from 'node:fs';
import { expect, test, type Page } from '@playwright/test';

// The scan block against the real server (the Node API bundle): code step, saving, the report email, a live session, the OAuth return.
// HubSpot is stubbed; the server, Postgres, the file store and the in-memory mailer are real.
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

const USE_CASES = ['Support inbox', 'Lead qualification', 'Sales outreach', 'Content generation', 'Research and summaries', 'Data extraction and enrichment', 'Internal assistant or chat', 'Document processing', 'Monitoring and alerts', 'Other'];

test('home report: "What does this workflow do?" only after the code, same copy as the portal, saves to the workflow', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  // An anonymous (unsaved) result has no control.
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
  await expect(page.getByLabel('What does this workflow do?')).toHaveCount(0);
  await askForCode(page, email);
  await expect(page.getByLabel('What does this workflow do?')).toHaveCount(0);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  const select = page.getByLabel('What does this workflow do?');
  await expect(select).toBeVisible();
  expect(await select.evaluate((el) => el.tagName)).toBe('SELECT');
  await expect(page.getByText('Optional. It helps us compare your workflow with similar ones.')).toBeVisible();
  expect(await select.locator('option').allTextContents()).toEqual(['Choose one', ...USE_CASES]);
  await expect(select).toHaveValue('');
  await select.selectOption({ label: 'Lead qualification' });
  await expect(page.locator('[data-r-uc-status]')).toHaveText('Saved');
  // Saved on the workflow: the portal report shows the same choice.
  await page.goto('/account');
  await page.getByRole('link', { name: 'Open report' }).first().click();
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('lead_qualification');
});

test('home report: a failed use-case save says so and puts the old choice back', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByLabel('What does this workflow do?')).toBeVisible();
  await page.route(/\/api\/workflows\/[^/]+$/, (route) => (route.request().method() === 'PATCH' ? route.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"server_error"}' }) : route.continue()));
  await page.getByLabel('What does this workflow do?').selectOption('other');
  await expect(page.locator('[data-r-uc-status]')).toHaveText('We couldn’t save that. Try again.');
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('');
});

test('with a live session the scan block skips the email step', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);

  await upload(page, 'demo-3-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(1);
  await expect(page.getByLabel('Work email')).toHaveCount(0);
  await expect.poll(async () => (await lastMail(page, email))?.subject).toMatch(/^Full report: 1 cost hotspot in demo-3-before$/);
});

test('two workflows scanned together come in one email that opens the account page', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);

  await upload(page, 'demo-1-before.json', 'demo-3-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  await expect.poll(async () => (await lastMail(page, email))?.subject).toBe('Full report: 4 cost hotspots in 2 workflows');
  const mail = await lastMail(page, email);
  expect(mail!.text).toMatch(/Open the report: https?:\/\/[^\s]+\/account\n/);
  expect(mail!.text).not.toContain("/account/report");
});

test('the same workflow uploaded again replaces the saved one', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  // Scan the same file again after "Scan other files": the session is live, so it saves at once and the API replaces the row.
  await page.getByRole('button', { name: 'Scan other files' }).click();
  const saved = page.waitForResponse((r) => r.url().endsWith('/api/workflows') && r.request().method() === 'POST');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  const body = await (await saved).json();
  expect(body.saved).toHaveLength(1);
  expect(body.replaced).toEqual([body.saved[0].id]);
});

test('home report: a re-uploaded workflow keeps its saved use case', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await upload(page, 'demo-1-before.json');
  await askForCode(page, email);
  const code = await lastCode(page, email);
  for (let i = 0; i < 6; i++) await digit(page, i + 1).fill(code[i]!);
  await page.getByLabel('What does this workflow do?').selectOption('sales_outreach');
  await expect(page.locator('[data-r-uc-status]')).toHaveText('Saved');
  await page.getByRole('button', { name: 'Scan other files' }).click();
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByLabel('What does this workflow do?')).toHaveValue('sales_outreach');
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

// Saving follows "unsaved rows", not "locked rows" (review round 1).
async function signedIn(page: Page, email: string, ip: string) {
  const origin = new URL(page.url() === 'about:blank' ? 'http://localhost:8788' : page.url()).origin;
  const headers = { origin, 'cf-connecting-ip': ip };
  expect((await page.request.post('/api/auth/code', { headers, data: { email, purpose: 'sign-in' } })).status()).toBe(202);
  const code = await lastCode(page, email);
  expect((await page.request.post('/api/auth/verify', { headers, data: { email, code } })).status()).toBe(200);
}
const posts = (page: Page) => {
  const bodies: { items: { fileName: string }[] }[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().endsWith('/api/workflows')) bodies.push(JSON.parse(r.postData() || '{}')); });
  return bodies;
};
const demo = (name: string) => require_(name);
function require_(name: string) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  return JSON.parse(readFileSync(`tests/fixtures/${name}`, 'utf8'));
}
const asFile = (name: string, wf: unknown) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(wf)) });

test('signed in: a newer export of a workflow already on screen is saved too', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await signedIn(page, email, ip);
  const sent = posts(page);
  const v1 = { ...demo('demo-1-before.json'), id: 'wf-9' };
  const v2 = JSON.parse(JSON.stringify(v1));
  v2.nodes.find((n: { type: string }) => /agent$/i.test(n.type)).parameters.options = { systemMessage: 'Be brief. Answer in one line.' };
  await page.goto('/');
  await page.setInputFiles('input[type=file]', asFile('first.json', v1));
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect.poll(() => sent.length).toBe(1);
  await page.setInputFiles('input[type=file]', asFile('second.json', v2));
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]!.items.map((i) => i.fileName)).toEqual(['second.json']);
});

test('signed in: a scan with no hotspots is saved too', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await signedIn(page, email, ip);
  const sent = posts(page);
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-after.json');
  await expect(page.locator('scan-block')).toContainText('No cost hotspots');
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]!.items.map((i) => i.fileName)).toEqual(['demo-1-after.json']);
});

test('signed in: a file dropped while a save is running is saved by the next round', async ({ page }) => {
  const { email, ip } = unique();
  await asVisitor(page, ip);
  await signedIn(page, email, ip);
  const sent = posts(page);
  let first = true;
  await page.route('**/api/workflows', async (route) => {
    if (first) { first = false; await new Promise((r) => setTimeout(r, 1200)); }
    await route.continue();
  });
  await page.goto('/');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  await expect.poll(() => sent.length, { timeout: 10000 }).toBe(2);
  expect(sent[0]!.items.map((i) => i.fileName)).toEqual(['demo-1-before.json']);
  expect(sent[1]!.items.map((i) => i.fileName)).toEqual(['demo-3-before.json']);
  await page.getByTestId('workflow-row').nth(1).click();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(1);
  await expect(page.getByLabel('Work email')).toHaveCount(0);
});
