import { expect, test, type Page, type Request } from '@playwright/test';
import { readFile } from 'node:fs/promises';

// Plan 3, Task 8 against the Node API bundle and the Stripe/Holded stubs: the Orders page (board Portal, Orders), the inputs
// dialog (board Portal-Dialogs #1), the spend-proof step in the order dialog (P15), the invoices table (board Portal, Invoices
// and billing) and "orders page live" (P20): a server-side change shows on the open page without reload, and the page makes no
// request on a timer.
let counter = 0;
async function signedIn(page: Page): Promise<void> {
  counter += 1;
  const email = `inputs${counter}-${Date.now()}@acme.io`;
  const ip = `198.22.${counter % 250}.${(counter * 7) % 250 + 1}`;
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

/** Billing details and workflows saved through the API; returns the workflow ids. */
async function setup(page: Page, fixtures: string[] = ['demo-1-before.json']): Promise<string[]> {
  await signedIn(page);
  const res = await page.request.put('/api/billing', {
    headers: { Origin: origin(page) },
    data: { companyName: 'Acme Automation Ltd', billingEmail: 'ap@acme.example', country: 'US', addressLine1: '1 High Street', city: 'Town', postcode: '1000' },
  });
  expect(res.status()).toBe(200);
  const ids: string[] = [];
  for (const [i, f] of fixtures.entries()) {
    const workflow = JSON.parse(await readFile(`tests/fixtures/${f}`, 'utf8'));
    workflow.id = `wf-in-${i}-${counter}`;
    const saved = await page.request.post('/api/workflows', { headers: { Origin: origin(page) }, data: { items: [{ fileName: `flow-${i}.json`, workflow }], source: 'upload' } });
    expect(saved.status()).toBe(200);
    ids.push(((await saved.json()) as { saved: { id: string }[] }).saved[0]!.id);
  }
  return ids;
}

/** An order made through the API, with its Checkout Session; `pay` completes it through the stub and the signed webhook. */
async function order(page: Page, ids: string[]) {
  const made = await page.request.post('/api/orders', { headers: { Origin: origin(page) }, data: { workflowIds: ids, currency: 'USD', acceptTerms: true } });
  expect(made.status()).toBe(201);
  const { orderId } = (await made.json()) as { orderId: string };
  const co = await page.request.post(`/api/orders/${orderId}/checkout`, { headers: { Origin: origin(page) }, data: {} });
  const { url } = (await co.json()) as { url: string };
  const m = /^(.*\/stripe)\/pay\/(cs_test_\w+)$/.exec(url)!;
  const sessionId = m[2]!;
  const stub = m[1]!;
  return {
    orderId,
    pay: async () => {
      expect((await page.request.get(`${stub}/__pay/${sessionId}`, { maxRedirects: 0 })).status()).toBe(303);
      const hook = await page.request.post('/api/test/stripe-event', { headers: { Origin: origin(page) }, data: { type: 'checkout.session.completed', sessionId } });
      expect(hook.status()).toBe(200);
    },
  };
}

function apiLog(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => {
    if (new URL(r.url()).pathname.startsWith('/api/')) seen.push(r);
  });
  return seen;
}
const paths = (rs: Request[]) => rs.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);
const json = (name: string, data: unknown) => ({ name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)) });
const STRIPE_PAGE = /\/stripe\/pay\/cs_test_/;

test('orders page: the card of a paid order with the timeline and its dates, and "We need 10–20 past inputs"', async ({ page }) => {
  const ids = await setup(page);
  const o = await order(page, ids);
  await o.pay();
  const detail = await (await page.request.get(`/api/orders/${o.orderId}`)).json();
  const day = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', day: 'numeric', month: 'short' }).format(new Date(detail.paidAt));
  const year = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Madrid', year: 'numeric' }).format(new Date(detail.paidAt));
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByRole('heading', { name: 'flow-0.json · Size M · $690' })).toBeVisible();
  await expect(card).toContainText(`Order #${detail.number} · ${day} ${year}`);
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
  const steps = card.locator('.tl-step');
  await expect(steps).toHaveText([`Paid${day}`, `Data requested${day}`, 'In progress', 'Delivered', 'Measuring', 'Done']);
  await expect(steps.nth(1)).toHaveAttribute('aria-current', 'step');
  const need = card.getByTestId('inputs-card');
  await expect(need).toContainText('We need 10–20 past inputs for this workflow');
  await expect(need).toContainText('Export recent executions from n8n, or connect n8n and pick them. Remove personal data first.');
  await expect(need.getByRole('button', { name: 'Upload inputs' })).toHaveClass(/\bbp\b/);
  await expect(page.locator('main .bp')).toHaveCount(1);
  await expect(page.getByText('No orders yet')).toBeHidden();
});

test('inputs dialog (Portal-Dialogs #1): item counts, the email warning, Send disabled until the box, fewer than 10 allowed; the page updates from the event', async ({ page }) => {
  const ids = await setup(page);
  const o = await order(page, ids);
  await o.pay();
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  await card.getByRole('button', { name: 'Upload inputs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for flow-0.json' });
  await expect(dialog).toBeVisible();
  const number = (await (await page.request.get(`/api/orders/${o.orderId}`)).json()).number;
  await expect(dialog.getByText(`Order #${number}. We test the fixed copy on these and check it gives the same results.`)).toBeVisible();
  await expect(dialog.getByText('Pick a mix: typical messages and a few unusual ones.')).toBeVisible();
  await dialog.locator('[data-i-file]').setInputFiles([
    json('inputs-batch-1.json', Array.from({ length: 6 }, (_, i) => ({ text: `ticket ${i}` }))),
    json('inputs-batch-2.json', Array.from({ length: 4 }, (_, i) => ({ text: `from ana${i}@example.com` }))),
  ]);
  const files = dialog.getByTestId('input-file');
  await expect(files).toHaveCount(2);
  await expect(files.nth(0)).toContainText('inputs-batch-1.json');
  await expect(files.nth(0)).toContainText('6 items');
  await expect(files.nth(1)).toContainText('4 items');
  await expect(files.nth(1).getByTestId('input-warning')).toHaveText('This file looks like it has email addresses in it. Remove them or replace them with made-up ones.');
  await expect(files.nth(0).getByTestId('input-warning')).toHaveCount(0);
  await expect(dialog.getByText('10 inputs ready', { exact: true })).toBeVisible();
  const send = dialog.getByRole('button', { name: 'Send 10 inputs' });
  await expect(send).toBeDisabled();
  await expect(dialog.getByRole('checkbox', { name: /I confirm these inputs contain no personal or sensitive data, or that I have removed or anonymized it\. I’m responsible for what I send\./ })).toBeVisible();
  await expect(dialog.getByRole('link', { name: 'Data terms' })).toBeVisible();
  await expect(dialog.locator('.bp')).toHaveCount(1);
  // Remove the file with the email addresses: 6 inputs, allowed, with the hint.
  await files.nth(1).getByRole('button', { name: /Remove/ }).click();
  await expect(dialog.getByText('6 inputs ready · 10–20 needed')).toBeVisible();
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).check();
  const seen = apiLog(page);
  await dialog.getByRole('button', { name: 'Send 6 inputs' }).click();
  await expect(dialog).toBeHidden();
  // The order's `files` event redraws the card: the inputs, the total and the due date; no "We need" card any more.
  const sent = card.getByTestId('inputs-sent');
  await expect(sent).toContainText('Your inputs');
  await expect(sent).toContainText('inputs-batch-1.json');
  await expect(sent).toContainText(/6 inputs sent · Delivery due \d{1,2} [A-Z][a-z]{2}/);
  await expect(card.getByTestId('inputs-card')).toHaveCount(0);
  await expect(sent.getByRole('link', { name: 'inputs-batch-1.json' })).toHaveAttribute('href', new RegExp(`^/api/orders/${o.orderId}/files/[a-z2-7]{26}$`));
  await page.waitForTimeout(500);
  // One upload, one "done", and one read of the order for its `files` event (which may come before "done" is answered).
  expect(paths(seen).sort()).toEqual([`GET /api/orders/${o.orderId}`, `POST /api/orders/${o.orderId}/inputs`, `POST /api/orders/${o.orderId}/inputs/done`]);
});

test('the order dialog’s spend-proof step: only with a line that carries the guarantee; it uploads to the new order before payment (P15, QA28)', async ({ page }) => {
  await setup(page, ['demo-1-before.json', 'three-agents-l.json', 'demo-3-before.json']);
  await page.goto('/account');
  await page.getByRole('checkbox', { name: 'Select flow-0.json' }).check();
  await page.getByRole('button', { name: /^Order 1 fix/ }).click();
  let dialog = page.getByRole('dialog', { name: 'Order fix' });
  // A stated spend over the M threshold: the line carries the guarantee.
  await dialog.getByLabel('Your monthly model spend').fill('1,200');
  await dialog.getByLabel('Your monthly model spend').press('Tab');
  await expect(dialog.getByTestId('order-guarantee')).toHaveText('90-day payback guarantee');
  await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
  const created = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/orders' && r.request().method() === 'POST');
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  const { orderId } = await (await created).json();
  const step = dialog.getByTestId('proof-step');
  await expect(step.getByRole('heading', { name: 'Provider invoice for the payback guarantee' })).toBeVisible();
  await expect(step).toContainText('Upload your model provider’s invoice for the month you ordered. We use it to confirm your monthly spend. Optional. You can add it later on the Orders page, any time before delivery.');
  await expect(dialog.locator('.bp')).toHaveCount(1);
  await step.locator('[data-o-proof-file]').setInputFiles({ name: 'openai-nov.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% invoice\n%%EOF\n') });
  await expect(step.getByText('openai-nov.pdf')).toBeVisible();
  const files = (await (await page.request.get(`/api/orders/${orderId}`)).json()).files;
  expect(files).toEqual([expect.objectContaining({ kind: 'spend_proof', name: 'openai-nov.pdf' })]);
  await dialog.getByRole('button', { name: 'Continue to payment' }).click();
  await expect(page).toHaveURL(STRIPE_PAGE);

  // An S line without the guarantee (no spend stated, and the estimate is under the threshold), and an L line: no step.
  for (const [name, size] of [['flow-2.json', 'S'], ['flow-1.json', 'L']] as const) {
    await page.goto('/account');
    await page.getByRole('checkbox', { name: `Select ${name}` }).check();
    await page.getByRole('button', { name: /^Order 1 fix/ }).click();
    dialog = page.getByRole('dialog', { name: 'Order fix' });
    await expect(dialog.getByText(`${name} · Size ${size}`)).toBeVisible();
    await expect(dialog.getByTestId('order-guarantee')).toHaveCount(0);
    await dialog.getByRole('checkbox', { name: /I agree to the Terms/ }).check();
    await dialog.getByRole('button', { name: 'Continue to payment' }).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
  }
});

test('invoices table (board Portal): number, date, order, amount, Paid, the PDF; the banner’s "See the invoice" lands on the row', async ({ page }) => {
  const ids = await setup(page);
  const o = await order(page, ids);
  await o.pay();
  await expect.poll(async () => (await (await page.request.get('/api/invoices')).json()).invoices.length).toBe(1);
  const inv = (await (await page.request.get('/api/invoices')).json()).invoices[0];
  await page.goto(`/account/billing#invoice-${o.orderId}`);
  const row = page.locator(`#invoice-${o.orderId}`);
  await expect(row).toBeVisible();
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(`${inv.date}T00:00:00Z`));
  await expect(row.locator('td')).toHaveText([inv.number, date, `#${inv.orderNumber} · flow-0.json`, '$690', 'Paid', `PDF ${inv.number}`]);
  await expect(page.getByText('No invoices yet')).toBeHidden();
  await expect(page.getByRole('columnheader', { name: 'Invoice' })).toBeVisible();
  const pdf = row.getByRole('link', { name: /PDF/ });
  await expect(pdf).toHaveAttribute('href', `/api/invoices/${o.orderId}/pdf`);
  const download = page.waitForEvent('download');
  await pdf.click();
  expect((await download).suggestedFilename()).toBe(`invoice-${inv.number}.pdf`);

  // Holded down: the link answers 503 and the row says so (the 503 itself is covered by the worker tests).
  await page.route(`**/api/invoices/${o.orderId}/pdf`, (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable', message: 'x' }) }));
  await pdf.click();
  await expect(row.getByRole('alert')).toHaveText('We couldn’t load the invoice. Try again in a minute.');
});

test('orders page live: a server-side status change shows on the open page without reload; after 10 minutes no request but the stream', async ({ page }) => {
  await page.clock.install();
  const ids = await setup(page);
  const o = await order(page, ids);
  // Leave /account first, so its own stream (opened after sign-in) is not counted as this page's.
  await page.goto('about:blank');
  const seen = apiLog(page);
  const stream = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/stream');
  await page.goto('/account/orders');
  expect((await stream).status()).toBe(200);
  const card = page.locator(`#order-${o.orderId}`);
  await expect(card.getByTestId('order-status')).toHaveText('Waiting for payment');
  await expect(card.getByRole('button', { name: 'Continue to payment' })).toBeVisible();
  await page.evaluate(() => ((window as unknown as { __same: boolean }).__same = true));
  const loaded = seen.length;

  // Paid elsewhere: Stripe's webhook (the test hook signs it) moves the order on the server.
  await o.pay();
  await expect(card.getByTestId('order-status')).toHaveText('Data requested');
  await expect(card.getByTestId('inputs-card')).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __same?: boolean }).__same)).toBe(true);
  await page.waitForTimeout(1_000);
  // Only the order the event named was read (the invoice event needs no request).
  expect(paths(seen.slice(loaded)).every((p) => p === `GET /api/orders/${o.orderId}`)).toBe(true);
  expect(seen.length - loaded).toBeGreaterThanOrEqual(1);

  const settled = seen.length;
  await page.clock.fastForward('10:00');
  await page.waitForTimeout(1_500);
  expect(paths(seen.slice(settled))).toEqual([]);
  expect(paths(seen).filter((p) => p === 'GET /api/stream')).toHaveLength(1);
  expect(paths(seen).filter((p) => p === 'GET /api/orders')).toHaveLength(1);
});

test('an upload refused by the API shows why, in the dialog', async ({ page }) => {
  const ids = await setup(page);
  const o = await order(page, ids);
  await o.pay();
  await page.goto('/account/orders');
  await page.locator(`#order-${o.orderId}`).getByRole('button', { name: 'Upload inputs' }).click();
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for flow-0.json' });
  await dialog.locator('[data-i-file]').setInputFiles([
    { name: 'notes.docx', mimeType: 'application/octet-stream', buffer: Buffer.from('PK') },
    { name: 'broken.json', mimeType: 'application/json', buffer: Buffer.from('{"a":') },
  ]);
  await expect(dialog.getByTestId('input-file').nth(0)).toContainText('Use a .json, .csv or .txt file.');
  await expect(dialog.getByTestId('input-file').nth(1)).toContainText('This file isn’t valid JSON.');
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).check();
  await expect(dialog.getByRole('button', { name: 'Send inputs' })).toBeDisabled();
  // The server refuses a file the browser passed (here: the order was closed meanwhile).
  await page.route(`**/api/orders/${o.orderId}/inputs`, (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: 'not_accepting_inputs' }) }));
  await dialog.locator('[data-i-file]').setInputFiles([json('ok.json', [1, 2, 3])]);
  await dialog.getByRole('button', { name: 'Send 3 inputs' }).click();
  await expect(dialog.getByRole('status')).toHaveText('This order no longer takes new files.');
  await expect(dialog).toBeVisible();
});

const focusKey = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.getAttribute('data-focus-key') ?? document.activeElement?.tagName ?? null);

test('keyboard: after "Send N inputs" focus is on the order card or its "Upload more", never on <body> (QA30)', async ({ page }) => {
  const ids = await setup(page);
  const o = await order(page, ids);
  await o.pay();
  await page.goto('/account/orders');
  const card = page.locator(`#order-${o.orderId}`);
  const open = card.getByRole('button', { name: 'Upload inputs' });
  await open.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Send past inputs for flow-0.json' });
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-i-file]').setInputFiles([json('in.json', [1, 2, 3])]);
  await dialog.getByRole('checkbox', { name: /I confirm these inputs/ }).focus();
  await page.keyboard.press('Space');
  await dialog.getByRole('button', { name: 'Send 3 inputs' }).focus();
  await page.keyboard.press('Enter');
  await expect(dialog).toBeHidden();
  await expect(card.getByTestId('inputs-sent')).toBeVisible();
  await page.waitForTimeout(500); // any redraw from the order's event has happened
  expect([`more-${o.orderId}`, `card-${o.orderId}`]).toContain(await focusKey(page));
  expect(await focusKey(page)).not.toBe('BODY');
});

test('focus on a download link stays there when another order’s event redraws the list (QA30)', async ({ page }) => {
  const ids = await setup(page, ['demo-1-before.json', 'demo-2-before.json']);
  const a = await order(page, [ids[0]!]);
  await a.pay();
  const up = await page.request.post(`/api/orders/${a.orderId}/inputs`, {
    headers: { Origin: origin(page) },
    multipart: { file: { name: 'in.json', mimeType: 'application/json', buffer: Buffer.from('[1,2]') }, confirmNoPersonalData: 'true' },
  });
  expect(up.status()).toBe(200);
  const b = await order(page, [ids[1]!]);
  await page.goto('/account/orders');
  const link = page.locator(`#order-${a.orderId}`).getByRole('link', { name: 'in.json' });
  await link.focus();
  const key = await link.getAttribute('data-focus-key');
  expect(key).toMatch(/^file-[a-z2-7]{26}$/);
  // An unrelated order changes on the server: the list redraws from its event.
  await b.pay();
  await expect(page.locator(`#order-${b.orderId}`).getByTestId('order-status')).toHaveText('Data requested');
  await page.waitForTimeout(300);
  expect(await focusKey(page)).toBe(key);
  await expect(link).toBeFocused();
});
