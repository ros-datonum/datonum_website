import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 3, Task 15 against the Node API bundle. The n8n API itself is never reached here (P36(b)): every /api/n8n call is a
// Playwright route, and the sync's stream events come from the test-only /api/test/n8n-event hook (TEST_HOOKS), which
// publishes on the page's real stream. The guarded client end to end is Task 14's local TLS test.
let counter = 0;
async function signedIn(page: Page): Promise<void> {
  counter += 1;
  const email = `n8n${counter}-${Date.now()}@acme.io`;
  const ip = `198.23.${counter % 250}.${(counter * 7) % 250 + 1}`;
  await page.route('**/api/auth/code', (route) => route.continue({ headers: { ...route.request().headers(), 'cf-connecting-ip': ip } }));
  await page.goto('/sign-in');
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  const { code } = await (await page.request.get(`/api/test/last-code?email=${encodeURIComponent(email)}`)).json();
  for (let i = 0; i < 6; i++) await page.getByLabel(`Digit ${i + 1}`).fill(code[i]!);
  await expect(page).toHaveURL(/\/account$/);
}

const origin = (page: Page) => new URL(page.url()).origin;
const N8N = /\/api\/n8n(?:[/?]|$)/;
const SYNC_AT = Date.UTC(2026, 11, 5, 9, 14);
const CONNECTED = {
  connected: true, url: 'https://n8n.acme.io', connectedAt: SYNC_AT, syncing: false, pendingDisconnect: false,
  lastSync: { at: SYNC_AT, syncId: 's1', total: 6, added: 6, changed: 0, noAi: 2, failed: false },
};
const DISCONNECTED = { connected: false, url: null, connectedAt: null, lastSync: null, syncing: false, pendingDisconnect: false };
const ADVICE = 'Create a separate key for Datonum and delete it when we finish. An n8n API key can usually change workflows, not just read them. We only read. If your plan supports key scopes, give read access only.';

/** The browser's own rendering of "5 Dec, 09:14" for an epoch (the page shows local time). */
const localDayTime = (page: Page, ms: number) => page.evaluate((t) => {
  const f = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t));
  const g = (k: string) => f.find((p) => p.type === k)?.value ?? '';
  return `${Number(g('day'))} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(g('month')) - 1]}, ${g('hour')}:${g('minute')}`;
}, ms);

/** Routes /api/n8n*: `handlers` by "METHOD path"; anything else is a 500 so a stray call fails the test. Returns the log. */
async function fakeN8n(page: Page, handlers: Record<string, (route: Route) => Promise<void> | void>): Promise<string[]> {
  const log: string[] = [];
  await page.route(N8N, async (route) => {
    const u = new URL(route.request().url());
    const key = `${route.request().method()} ${u.pathname}`;
    log.push(key);
    const h = handlers[key];
    if (h) return h(route);
    return route.fulfill({ status: 500, json: { error: 'server_error' } });
  });
  return log;
}
const ok = (body: unknown, status = 200) => (route: Route) => route.fulfill({ status, json: body });

function apiLog(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
}
const paths = (rs: Request[]) => rs.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);

/** One n8n stream event to this account's open pages (test hook). */
async function event(page: Page, data: Record<string, unknown>): Promise<void> {
  const r = await page.request.post('/api/test/n8n-event', { headers: { Origin: origin(page) }, data });
  expect(r.status()).toBe(200);
}

test('n8n connection page: the board copy verbatim, with the read-only advice; one primary button', async ({ page }) => {
  await signedIn(page);
  await fakeN8n(page, { 'GET /api/n8n': ok(CONNECTED) });
  await page.goto('/account/n8n');
  await expect(page.getByRole('heading', { level: 1, name: 'n8n connection' })).toBeVisible();
  await expect(page.getByText('Connect once. Your workflows then sync to the Workflows page, and we scan the ones with AI nodes.')).toBeVisible();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByTestId('n8n-last-sync')).toHaveText(`Last sync ${await localDayTime(page, SYNC_AT)} · 6 workflows, 4 with AI nodes`);
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open workflows' })).toHaveAttribute('href', '/account');
  await expect(page.getByLabel('n8n URL')).toHaveValue('https://n8n.acme.io');
  await expect(page.getByLabel('API key')).toHaveValue('••••••••••••••••••••');
  await expect(page.getByTestId('n8n-advice')).toHaveText(ADVICE);
  await expect(page.getByRole('button', { name: 'Disconnect' })).toBeVisible();
  await expect(page.locator('main .bp')).toHaveCount(1);
  await expect(page.getByRole('link', { name: 'n8n connection' })).toHaveAttribute('aria-current', 'page');
});

test('connect: a wrong key and a refused URL in the page’s words; then connected, the key never shown again', async ({ page }) => {
  await signedIn(page);
  const sent: unknown[] = [];
  let answer = 0;
  const answers = [
    { status: 400, json: { error: 'n8n_key' } },
    { status: 400, json: { error: 'bad_n8n_url', reason: 'private-host' } },
    { status: 200, json: { connected: true, url: 'https://n8n.acme.io', syncId: 's2' } },
  ];
  await fakeN8n(page, {
    'GET /api/n8n': ok(DISCONNECTED),
    'PUT /api/n8n': (route) => {
      sent.push(route.request().postDataJSON());
      return route.fulfill(answers[answer++]!);
    },
  });
  await page.goto('/account/n8n');
  await expect(page.getByTestId('n8n-advice')).toHaveText(ADVICE);
  const connect = page.getByRole('button', { name: 'Connect n8n' });
  await connect.click();
  await expect(page.locator('[data-status]')).toHaveText('Enter your n8n URL and an API key.');
  await expect(page.getByLabel('n8n URL')).toBeFocused();
  await page.getByLabel('n8n URL').fill('https://n8n.acme.io');
  await page.getByLabel('API key').fill('n8n_api_secret_value');
  await connect.click();
  await expect(page.locator('[data-status]')).toHaveText('We couldn’t read your workflows with this key.');
  await expect(page.getByLabel('API key')).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', { name: 'Connect n8n' }).click();
  await expect(page.locator('[data-status]')).toHaveText('We can only reach an n8n on the public internet.');
  await expect(page.getByLabel('n8n URL')).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', { name: 'Connect n8n' }).click();
  await expect(page.getByText('Connected', { exact: true })).toBeVisible();
  await expect(page.getByTestId('n8n-progress')).toHaveText('Syncing your workflows.');
  await expect(page.getByLabel('API key')).toHaveValue('••••••••••••••••••••');
  expect(await page.content()).not.toContain('n8n_api_secret_value');
  expect(sent).toEqual(Array(3).fill({ url: 'https://n8n.acme.io', apiKey: 'n8n_api_secret_value' }));
});

test('the open n8n page shows progress and the result from stream events, with no repeated GET /api/n8n', async ({ page }) => {
  await signedIn(page);
  const log = await fakeN8n(page, { 'GET /api/n8n': ok(CONNECTED), 'POST /api/n8n/sync': ok({ syncId: 's3' }, 202) });
  const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
  await page.goto('/account/n8n');
  await stream;
  await expect(page.getByTestId('n8n-last-sync')).toBeVisible();
  await page.getByRole('button', { name: 'Sync now' }).click();
  await expect(page.getByTestId('n8n-progress')).toHaveText('Syncing your workflows.');
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeDisabled();
  await event(page, { phase: 'started' });
  await event(page, { phase: 'progress', done: 10, total: 25 });
  await expect(page.getByTestId('n8n-progress')).toHaveText('Syncing: 10 of 25 workflows read.');
  await event(page, { phase: 'progress', done: 20, total: 25 });
  await expect(page.getByTestId('n8n-progress')).toHaveText('Syncing: 20 of 25 workflows read.');
  await event(page, { phase: 'done', total: 25, added: 20, changed: 0, noAi: 5 });
  await expect(page.getByTestId('n8n-last-sync')).toHaveText(/^Last sync \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2} · 25 workflows, 20 with AI nodes$/);
  await expect(page.getByRole('button', { name: 'Sync now' })).toBeEnabled();
  // A failed sync says why, from the event alone.
  await event(page, { phase: 'failed', reason: 'too_many_workflows' });
  await expect(page.getByTestId('n8n-sync-failed')).toHaveText('You can keep 200 workflows. Remove some, then sync again.');
  expect(log).toEqual(['GET /api/n8n', 'POST /api/n8n/sync']);
});

test('n8n page makes no idle requests: after load and 10 minutes, only the one open stream', async ({ page }) => {
  await page.clock.install();
  await signedIn(page);
  await fakeN8n(page, { 'GET /api/n8n': ok({ ...CONNECTED, syncing: true }) });
  const seen = apiLog(page);
  const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
  await page.goto('/account/n8n');
  expect((await stream).status()).toBe(200);
  await expect(page.getByTestId('n8n-progress')).toBeVisible();
  await page.waitForTimeout(1_000);
  const loaded = seen.length;
  await page.clock.fastForward('10:00');
  await page.waitForTimeout(1_500);
  expect(paths(seen.slice(loaded))).toEqual([]);
  expect(paths(seen).filter((p) => p === 'GET /api/stream')).toHaveLength(1);
  expect(paths(seen).filter((p) => p === 'GET /api/n8n')).toHaveLength(1);
});

/* ---------- "Pick from n8n" in the inputs dialog, and the report's runs ---------- */

async function paidOrder(page: Page): Promise<{ orderId: string; workflowId: string }> {
  const res = await page.request.put('/api/billing', {
    headers: { Origin: origin(page) },
    data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' },
  });
  expect(res.status()).toBe(200);
  const workflow = JSON.parse(await readFile('tests/fixtures/demo-2-before.json', 'utf8'));
  workflow.id = `wf-n8n-${counter}`;
  const saved = await page.request.post('/api/workflows', { headers: { Origin: origin(page) }, data: { items: [{ fileName: 'support-inbox', workflow }], source: 'upload' } });
  const workflowId = ((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id;
  const made = await page.request.post('/api/orders', { headers: { Origin: origin(page) }, data: { workflowIds: [workflowId], currency: 'USD', acceptTerms: true } });
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: { Origin: origin(page) }, data: {} });
  const { url } = (await co.json()) as { url: string };
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(url)!;
  expect((await page.request.get(`${m[1]}/__pay/${m[2]}`, { maxRedirects: 0 })).status()).toBe(303);
  const hook = await page.request.post('/api/test/stripe-event', { headers: { Origin: origin(page) }, data: { type: 'checkout.session.completed', sessionId: m[2] } });
  expect(hook.status()).toBe(200);
  return { orderId, workflowId };
}

/** The order's lines as synced from n8n (the e2e cannot sync): GET /api/orders answers with `n8n: true` on them. */
async function linesFromN8n(page: Page): Promise<void> {
  await page.route(/\/api\/orders(?:\/[^/]+)?$/, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    const mark = (o: { lines: { n8n?: boolean }[] }) => o.lines.forEach((l) => (l.n8n = true));
    if (Array.isArray(body.orders)) body.orders.forEach(mark);
    else if (body.lines) mark(body);
    await route.fulfill({ response: res, json: body });
  });
}

const executions = Array.from({ length: 14 }, (_, i) => ({ id: String(48211 - i * 7), startedAt: Date.UTC(2026, 11, 4, 16, 2) - i * 600_000 }));

test('inputs dialog: "Pick from n8n" — recent executions, 10–20 selected, the consent box, sent with the order', async ({ page }) => {
  await signedIn(page);
  const o = await paidOrder(page);
  await linesFromN8n(page);
  const posted: unknown[] = [];
  const log = await fakeN8n(page, {
    'GET /api/n8n': ok(CONNECTED),
    'GET /api/n8n/executions': ok({ executions }),
  });
  const checked: unknown[] = [];
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n/check`, async (route) => {
    checked.push(route.request().postDataJSON());
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { executions: ids.map((id) => ({ id, size: 200, items: 1, hints: [], tooLarge: false })) } });
  });
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n`, async (route) => {
    posted.push(route.request().postDataJSON());
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { files: ids.map((id) => ({ id: `f${id}`, execution: id, name: `execution-${id}.json`, items: 1 })), items: ids.length } });
  });
  await page.goto('/account/orders');
  await page.locator(`#order-${o.orderId}`).getByRole('button', { name: 'Upload inputs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for support-inbox' });
  const pick = dialog.getByRole('tab', { name: 'Pick from n8n' });
  await expect(pick).toHaveAttribute('aria-selected', 'true');
  await expect(dialog.getByRole('tab', { name: 'Upload files' })).toHaveAttribute('aria-selected', 'false');
  await expect(dialog.getByText('Recent executions · support-inbox')).toBeVisible();
  const boxes = dialog.getByTestId('n8n-executions').getByRole('checkbox');
  await expect(boxes).toHaveCount(14);
  await expect(dialog.getByTestId('n8n-executions').locator('li').first()).toContainText('#48211');
  await expect(dialog.getByText('Pick a mix: typical messages and a few unusual ones.')).toBeVisible();
  for (let i = 0; i < 9; i++) await boxes.nth(i).check();
  await expect(dialog.getByTestId('n8n-selected')).toHaveText('9 selected · 10–20 needed');
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).check();
  // Nine is fewer than an n8n pick takes: not sendable yet.
  await expect(dialog.getByRole('button', { name: 'Send 9 inputs' })).toBeDisabled();
  for (let i = 9; i < 14; i++) await boxes.nth(i).check();
  await expect(dialog.getByTestId('n8n-selected')).toHaveText('14 selected · 10–20 needed');
  await expect(dialog.getByText('14 inputs ready', { exact: true })).toBeVisible();
  await expect(dialog.locator('.bp')).toHaveCount(1);
  // Nothing goes until the picked executions were checked for personal data (QA40).
  await expect(dialog.getByRole('button', { name: 'Send 14 inputs' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Check for personal data' }).click();
  await expect(dialog.getByTestId('n8n-checked')).toHaveText('None of these look like they have email addresses or phone numbers in them.');
  expect(checked).toEqual([{ executionIds: executions.map((e) => e.id) }]);
  expect(posted).toEqual([]);
  // Keyboard: the tabs move with the arrow keys.
  await pick.focus();
  await page.keyboard.press('ArrowRight');
  await expect(dialog.getByRole('tab', { name: 'Upload files' })).toBeFocused();
  await page.keyboard.press('ArrowLeft');
  await expect(pick).toBeFocused();
  await dialog.getByRole('button', { name: 'Send 14 inputs' }).click();
  await expect(dialog).toBeHidden();
  expect(posted).toEqual([{ executionIds: executions.map((e) => e.id), confirmNoPersonalData: true }]);
  expect(log).toEqual(['GET /api/n8n', 'GET /api/n8n/executions']);
});

test('final fix 9: a send whose executions were all on the order already stays open and says so (not a success)', async ({ page }) => {
  await signedIn(page);
  const o = await paidOrder(page);
  await linesFromN8n(page);
  await fakeN8n(page, { 'GET /api/n8n': ok(CONNECTED), 'GET /api/n8n/executions': ok({ executions }) });
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n/check`, async (route) => {
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { executions: ids.map((id) => ({ id, size: 200, items: 1, hints: [], tooLarge: false })) } });
  });
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n`, async (route) => {
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { files: [], items: 0, skipped: ids } });
  });
  await page.goto('/account/orders');
  await page.locator(`#order-${o.orderId}`).getByRole('button', { name: 'Upload inputs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for support-inbox' });
  const boxes = dialog.getByTestId('n8n-executions').getByRole('checkbox');
  for (let i = 0; i < 10; i++) await boxes.nth(i).check();
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).check();
  await dialog.getByRole('button', { name: 'Check for personal data' }).click();
  await dialog.getByRole('button', { name: 'Send 10 inputs' }).click();
  await expect(dialog.getByRole('status').filter({ hasText: 'We already have these executions for this order. To add more, pick other ones.' })).toBeVisible();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId('n8n-selected')).toHaveText('0 selected · 10–20 needed');
});

test('inputs dialog: the personal-data hints show before anything is sent; a changed selection needs a new check (QA40)', async ({ page }) => {
  await signedIn(page);
  const o = await paidOrder(page);
  await linesFromN8n(page);
  await fakeN8n(page, { 'GET /api/n8n': ok(CONNECTED), 'GET /api/n8n/executions': ok({ executions }) });
  const posted: unknown[] = [];
  let checks = 0;
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n/check`, async (route) => {
    checks += 1;
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { executions: ids.map((id) => ({ id, size: 200, items: 1, hints: id === '48211' ? ['email'] : [], tooLarge: false })) } });
  });
  await page.route(`**/api/orders/${o.orderId}/inputs/from-n8n`, async (route) => {
    posted.push(route.request().postDataJSON());
    const ids = (route.request().postDataJSON() as { executionIds: string[] }).executionIds;
    await route.fulfill({ json: { items: ids.length, files: ids.map((id) => ({ id: `f${id}`, execution: id, name: `execution-${id}.json`, items: 1 })) } });
  });
  await page.goto('/account/orders');
  await page.locator(`#order-${o.orderId}`).getByRole('button', { name: 'Upload inputs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for support-inbox' });
  const boxes = dialog.getByTestId('n8n-executions').getByRole('checkbox');
  for (let i = 0; i < 10; i++) await boxes.nth(i).check();
  await dialog.getByRole('button', { name: 'Check for personal data' }).click();
  await expect(dialog.getByTestId('n8n-warning')).toHaveText(['This execution looks like it has email addresses in it. Untick it and pick another one.']);
  await expect(boxes.nth(0)).toHaveAccessibleDescription('This execution looks like it has email addresses in it. Untick it and pick another one.');
  expect(posted).toEqual([]);
  // Unticking it and picking another: the new selection is checked again before it can go.
  await boxes.nth(0).uncheck();
  await boxes.nth(10).check();
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).check();
  await expect(dialog.getByRole('button', { name: 'Send 10 inputs' })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Check for personal data' }).click();
  await expect(dialog.getByTestId('n8n-checked')).toBeVisible();
  await expect(dialog.getByTestId('n8n-warning')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Send 10 inputs' }).click();
  await expect(dialog).toBeHidden();
  expect(checks).toBe(2);
  expect(posted).toEqual([{ executionIds: executions.slice(1, 11).map((e) => e.id), confirmNoPersonalData: true }]);
});

test('report: runs read from n8n executions show with their date and unlock the guarantee line when the estimate meets the threshold', async ({ page }) => {
  await signedIn(page);
  const o = await paidOrder(page);
  await page.goto(`/account/report?id=${o.workflowId}`);
  const card = page.getByTestId('fix-card');
  await expect(card).toBeVisible();
  await expect(card.getByText('90-day payback guarantee', { exact: true })).toHaveCount(0);
  // The same workflow with runs read from n8n (and the model the client named): the estimate passes the M threshold.
  const at = Date.UTC(2026, 11, 5, 12);
  await page.route(`**/api/workflows/${o.workflowId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    await route.fulfill({ response: res, json: { ...body, runsPerMonth: null, agentModel: 'gpt-6-astra', n8nRunsPerMonth: 50_000, n8nRunsAt: at } });
  });
  await page.reload();
  await expect(page.getByLabel('Runs per month')).toHaveValue('50,000');
  await expect(page.getByTestId('runs-from-n8n')).toHaveText('Read from n8n executions, 5 Dec');
  await expect(page.getByTestId('dollar-totals')).toBeVisible();
  await expect(page.getByTestId('fix-card').getByText('90-day payback guarantee', { exact: true })).toBeVisible();
  await expect(page.getByTestId('fix-guarantee-condition')).toHaveCount(0);
  // Saving another model leaves the runs to n8n: the figure read from n8n is not sent as the client's own (QA41).
  const patch = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/workflows/${o.workflowId}`);
  await page.getByLabel('Agent model').fill('gpt-6.2-astra');
  await page.getByRole('button', { name: 'Update estimate' }).click();
  expect((await patch).postDataJSON()).toEqual({ agentModel: 'gpt-6.2-astra' });
  // The save redraws the form from what was saved: wait for it, as a person does, before typing again (typing while the save
  // is in flight was lost in that redraw: the known flake of this test).
  await expect(page.getByText('Saved. The estimate is below.')).toBeVisible();
  // Typing in the runs field makes it the client's own figure.
  const patch2 = page.waitForRequest((r) => r.method() === 'PATCH' && new URL(r.url()).pathname === `/api/workflows/${o.workflowId}`);
  await page.getByLabel('Runs per month').fill('1,200');
  await page.getByRole('button', { name: 'Update estimate' }).click();
  expect((await patch2).postDataJSON()).toEqual({ runsPerMonth: 1200, agentModel: 'gpt-6.2-astra' });
});
