import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { classAFactsSchema } from '../../src/lib/scanner/features';
import { confirm, digits, stubApi } from './api-stub';

const HS = /^https:\/\/api(-eu1)?\.hsforms\.com\//;
test('demo 1 before shows 3 hotspots, size M, $690', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toContainText('3 cost hotspots');
  await expect(page.getByTestId('scan-summary')).toContainText('Size M');
  await expect(page.getByTestId('scan-summary')).toContainText('$690');
});
test('same file twice counts once', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-1-before.json']);
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
});
test('credentials file shows the right error', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/credentials.json');
  await expect(page.getByRole('alert')).toContainText('This isn’t an n8n workflow file');
});
test('details open only after the code', async ({ page }) => {
  // Changed with the flow: the email step is now a code step (board Auth, state 4).
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText('Enter the code we sent to ros@example.com to open the full report.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open the report' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Google' })).toHaveAttribute('href', '/api/auth/google/start?return=%2F%3Fscan%3Dreport');
  await expect(page.getByRole('link', { name: 'Microsoft' })).toHaveAttribute('href', '/api/auth/microsoft/start?return=%2F%3Fscan%3Dreport');
  await expect(page.getByText('comes to your email')).toBeVisible();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  expect(calls.save).toHaveLength(0);
  await digits(page, '123456');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  expect(calls.verify).toEqual([{ email: 'ros@example.com', code: '123456' }]);
  expect(calls.save).toHaveLength(1);
});

test('a wrong code keeps the report closed and empties the boxes', async ({ page }) => {
  const hs: string[] = []; await page.route(HS, r => { hs.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await digits(page, '000000');
  await expect(page.getByRole('alert').filter({ hasText: 'That code doesn’t match' })).toBeVisible();
  for (let i = 1; i <= 6; i++) await expect(page.getByLabel(`Digit ${i}`)).toHaveValue('');
  await expect(page.getByLabel('Digit 1')).toBeFocused();
  // The focused invalid box keeps the shared focus outline on top of its error ring (review I-1).
  await expect(page.getByLabel('Digit 1')).toHaveAttribute('aria-invalid', 'true');
  await expect(page.getByLabel('Digit 1')).toHaveCSS('outline-style', 'solid');
  await expect(page.getByLabel('Digit 1')).toHaveCSS('outline-width', '2px');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  expect(hs).toHaveLength(0); expect(calls.save).toHaveLength(0);
  await digits(page, '123456');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
});

test('the code step offers a new code after the wait, keeps the ticked box, and shows a refused resend\'s wait', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  const calls = await stubApi(page);
  // Later routes win: the first code waits 2 s, the second is refused (429) with a 2 s wait, the third goes out.
  const sends: any[] = [];
  await page.route('**/api/auth/code', r => {
    sends.push(JSON.parse(r.request().postData() || '{}'));
    const refused = sends.length === 2;
    return r.fulfill({ status: refused ? 429 : 202, contentType: 'application/json', body: JSON.stringify(refused ? { error: 'too_many', retryAfter: 2 } : { resendAfter: 2 }) });
  });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com');
  await page.getByLabel('Email me tips and offers about my workflows. You can unsubscribe at any time.').check();
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  const line = page.locator('[data-resend]');
  await expect(line).toHaveText('No email? Check spam, or resend in 0:02.');
  await expect(page.getByRole('button', { name: 'Use a different email' })).toBeVisible();
  await page.getByLabel('Digit 1').click(); await page.keyboard.type('12');
  await expect(line).toHaveText('No email? Check spam, or send a new code.');
  // The countdown redraws only its line: typed digits stay.
  await expect(page.getByLabel('Digit 2')).toHaveValue('2');
  await page.getByRole('button', { name: 'send a new code', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Too many codes requested.' })).toHaveText('Too many codes requested.');
  // The countdown ticks beside the alert, outside the live region (review M-3).
  await expect(page.locator('[data-code-err]')).toContainText(/^Too many codes requested\. Try again in 0:0\d\.$/);
  // A refused resend is painted in place: the typed digits stay and focus goes to the first empty box.
  await expect(page.getByLabel('Digit 1')).toHaveValue('1');
  await expect(page.getByLabel('Digit 2')).toHaveValue('2');
  await expect(page.getByLabel('Digit 3')).toBeFocused();
  await expect(line).toContainText('resend in 0:0');
  await expect(line).toHaveText('No email? Check spam, or send a new code.');
  await expect(page.getByRole('alert').filter({ hasText: 'Too many codes' })).toHaveCount(0);
  await page.getByRole('button', { name: 'send a new code', exact: true }).click();
  await expect(line).toHaveText('No email? Check spam, or resend in 0:02.');
  expect(sends).toEqual([0, 1, 2].map(() => ({ email: 'ros@example.com', purpose: 'sign-in' })));
  await digits(page, '123456');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  // The box ticked on the email step still goes with the confirmation after the resends.
  expect(calls.verify).toEqual([{ email: 'ros@example.com', code: '123456', marketing: true }]);
});

test('after a wrong code, a refused resend clears the boxes\' invalid state with the wrong-code message (review M-8)', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  await stubApi(page);
  let sends = 0;
  await page.route('**/api/auth/code', r => {
    sends += 1;
    const refused = sends === 2;
    return r.fulfill({ status: refused ? 429 : 202, contentType: 'application/json', body: JSON.stringify(refused ? { error: 'too_many', retryAfter: 2 } : { resendAfter: 30 }) });
  });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await digits(page, '000000');
  await expect(page.getByRole('alert').filter({ hasText: 'That code doesn’t match' })).toBeVisible();
  for (let i = 1; i <= 6; i++) await expect(page.getByLabel(`Digit ${i}`)).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('button', { name: 'Send a new code', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'Too many codes requested.' })).toBeVisible();
  await expect(page.getByRole('alert').filter({ hasText: 'That code doesn’t match' })).toHaveCount(0);
  for (let i = 1; i <= 6; i++) await expect(page.getByLabel(`Digit ${i}`)).not.toHaveAttribute('aria-invalid', /.*/);
});

test('after a wrong code, a resend that fails to send also clears the boxes\' invalid state (review m-6)', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  await stubApi(page);
  let sends = 0;
  await page.route('**/api/auth/code', r => {
    sends += 1;
    const failed = sends === 2;
    return r.fulfill({ status: failed ? 502 : 202, contentType: 'application/json', body: JSON.stringify(failed ? { error: 'mail_failed' } : { resendAfter: 30 }) });
  });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await digits(page, '000000');
  await expect(page.getByRole('alert').filter({ hasText: 'That code doesn’t match' })).toBeVisible();
  await page.getByRole('button', { name: 'Send a new code', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'That code doesn’t match' })).toHaveCount(0);
  for (let i = 1; i <= 6; i++) await expect(page.getByLabel(`Digit ${i}`)).not.toHaveAttribute('aria-invalid', /.*/);
});

test('the HubSpot lead is posted only after the code is confirmed, with the plan-1 fields', async ({ page }) => {
  const hs: any[] = []; await page.route(HS, r => { hs.push(JSON.parse(r.request().postData() || '{}')); r.fulfill({ status: 200, body: '{}' }); });
  await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByLabel('Digit 1')).toBeVisible();
  await digits(page, '000000');
  await expect(page.getByRole('alert').filter({ hasText: 'doesn’t match' })).toBeVisible();
  expect(hs).toHaveLength(0);
  await digits(page, '123456');
  await expect.poll(() => hs.length).toBe(1);
  expect(hs[0].fields.map((f: any) => f.name).sort()).toEqual(['email', 'scan_ai_nodes', 'scan_rules', 'scan_sizes', 'scan_workflows']);
});

test('a live session skips the email step and saves straight away', async ({ page }) => {
  const hs: any[] = []; await page.route(HS, r => { hs.push(1); r.fulfill({ status: 200, body: '{}' }); });
  const calls = await stubApi(page, { signedIn: true });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect(page.getByLabel('Work email')).toHaveCount(0);
  await expect(page.getByText('Thanks. The full report is open below.')).toBeVisible();
  expect(calls.code).toHaveLength(0);
  expect(calls.save).toHaveLength(1);
  expect(calls.save[0]).toMatchObject({ source: 'upload', origin: 'scan', currency: 'USD', items: [{ fileName: 'demo-1-before.json' }] });
  // A second file is saved on its own, without asking again.
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  await expect.poll(() => calls.save.length).toBe(2);
  expect(calls.save[1].items.map((i: any) => i.fileName)).toEqual(['demo-3-before.json']);
});

test('signed out the block says the file stays in the browser; signed in it says a copy without keys is saved', async ({ page }) => {
  await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toContainText('read in your browser');
  await expect(page.getByTestId('scan-summary')).not.toContainText('saved to your account');
  const signed = await page.context().newPage();
  await stubApi(signed, { signedIn: true });
  await signed.goto('/'); await signed.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(signed.getByTestId('scan-summary')).toContainText('a copy without keys is saved to your account');
  await expect(signed.getByTestId('scan-summary')).not.toContainText('read in your browser');
});

test('the scan block looks up the session on the first file pick, not on page load, and only once', async ({ page }) => {
  const calls = await stubApi(page, { signedIn: true });
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  // The header makes its own lookup on every page; the scan block adds none until a file is picked.
  const me = () => calls.all.filter((c) => c.includes('/api/auth/me')).length;
  const onLoad = me();
  expect(onLoad).toBe(1);
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toContainText('a copy without keys is saved to your account');
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  expect(me()).toBe(onLoad + 1);
});

test('a save that is refused says why: too many workflows, too large', async ({ page }) => {
  await stubApi(page, { signedIn: true, saveError: { status: 409, error: 'too_many_workflows' } });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByRole('alert').filter({ hasText: 'You can keep up to 200 workflows. Remove some, then try again.' })).toBeVisible();
  const big = await page.context().newPage();
  await stubApi(big, { signedIn: true, saveError: { status: 413, error: 'too_large' } });
  await big.goto('/'); await big.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(big.getByRole('alert').filter({ hasText: 'This scan is too big to save at once. Try fewer files.' })).toBeVisible();
});

test('one anonymous facts request per scan result, valid class-A facts and nothing else', async ({ page }) => {
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toBeVisible();
  await expect.poll(() => calls.anon.length).toBe(1);
  expect(Object.keys(calls.anon[0])).toEqual(['facts']);
  expect(calls.anon[0].facts).toHaveLength(1);
  const f = calls.anon[0].facts[0];
  expect(classAFactsSchema.safeParse(f).success).toBe(true);
  expect(f.outcome).toMatchObject({ source: 'anonymous', page: 'home', country: null });
  expect(f.workflow.size).toBe('M');
  expect(f.outcome.hotspots).toHaveLength(3);
  // Nothing else left the page, and nothing before confirmation but the facts.
  await page.waitForTimeout(300);
  expect(calls.anon).toHaveLength(1);
  expect(calls.all.filter((c) => !c.includes('/api/auth/me') && !c.includes('/api/geo') && !c.includes('/api/scans/anonymous'))).toEqual([]);
});

test('privacy: no prompt text and no node name leaves the page before the code is confirmed', async ({ page }) => {
  // Real request bodies, captured in the browser. Two fixtures: one with prompts, tools and names, one with secrets in it.
  const bodies: string[] = [];
  page.on('request', (r) => { const b = r.postData(); if (b) bodies.push(`${r.method()} ${new URL(r.url()).pathname} ${b}`); });
  const calls = await stubApi(page);
  const files = ['tests/fixtures/demo-1-before.json', 'tests/fixtures/ai-with-secrets.json', 'tests/fixtures/rag-docs-agent.json'];
  await page.goto('/'); await page.setInputFiles('input[type=file]', files);
  await expect(page.getByTestId('scan-summary')).toBeVisible();
  await expect.poll(() => calls.anon.length).toBe(1);
  expect(calls.anon[0].facts).toHaveLength(files.length);
  for (const f of calls.anon[0].facts) expect(classAFactsSchema.safeParse(f).success).toBe(true);

  // Every string a person wrote: workflow and file names, node names, and any string value of a node's parameters (prompts, URLs, paths).
  const secrets = new Set<string>(files.map((f) => f.split('/').pop()!));
  const walk = (v: unknown, inParams: boolean) => {
    // Free text has spaces, slashes, colons or expressions; a bare word in a parameter ("retrieve", a model id) can be a legal enum value.
    if (typeof v === 'string') { if (inParams && v.length >= 8 && /[\s/:{]/.test(v)) secrets.add(v); return; }
    if (Array.isArray(v)) return v.forEach((x) => walk(x, inParams));
    if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) walk(x, inParams || k === 'parameters');
  };
  for (const f of files) {
    const wf = JSON.parse(readFileSync(f, 'utf8'));
    for (const w of Array.isArray(wf) ? wf : [wf]) {
      if (typeof w.name === 'string' && w.name.length >= 4) secrets.add(w.name);
      for (const n of w.nodes ?? []) if (typeof n.name === 'string' && n.name.length >= 4) secrets.add(n.name);
      walk(w.nodes, false);
    }
  }
  expect(secrets.size).toBeGreaterThan(10);
  const sent = bodies.join('\n');
  expect(sent).toContain('/api/scans/anonymous');
  for (const secret of secrets) {
    // JSON.stringify gives the form the string would take inside a body.
    const inBody = JSON.stringify(secret).slice(1, -1);
    // Names are checked as whole JSON strings: "Agent" must not be sent, the enum "agent" is fine.
    expect(sent.includes(inBody) && (/[\s/:{]/.test(secret) || sent.includes(`"${inBody}"`)), `leaked: ${secret.slice(0, 40)}`).toBe(false);
  }
  expect(sent).not.toMatch(/https?:\/\//);
  // Before confirmation only the facts request has a body.
  expect(bodies.every((b) => b.startsWith('POST /api/scans/anonymous '))).toBe(true);
});

test('after the code is confirmed the saved workflows carry class-A facts, the sanitized copy and nothing else new', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect.poll(() => calls.anon.length).toBe(1);
  await confirm(page);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  expect(calls.save).toHaveLength(1);
  const item = calls.save[0].items[0];
  expect(Object.keys(item).sort()).toEqual(['facts', 'fileName', 'workflow']);
  expect(classAFactsSchema.safeParse(item.facts).success).toBe(true);
  expect(calls.anon).toHaveLength(1); // the save is not a second anonymous scan
});

test('a signed-in visitor\'s save from the scan block carries class-A facts', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  const calls = await stubApi(page, { signedIn: true });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await expect.poll(() => calls.save.length).toBe(1);
  const item = calls.save[0].items[0];
  expect(item.facts).toBeTruthy();
  expect(classAFactsSchema.safeParse(item.facts).success).toBe(true);
  expect(calls.anon).toHaveLength(0); // signed in: the saved copy carries the facts
});

test('the Google link keeps the scan in sessionStorage, never in the URL', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  await stubApi(page);
  await page.route('**/api/auth/google/start*', (r) => r.fulfill({ status: 200, contentType: 'text/html', body: '<html>provider</html>' }));
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await page.getByRole('link', { name: 'Google' }).click();
  await expect(page).toHaveURL(/\/api\/auth\/google\/start\?return=%2F%3Fscan%3Dreport$/);
  const stored = await page.evaluate(() => sessionStorage.getItem('datonum:pending-scan'));
  expect(stored).toContain('Pick 3 tickets');
});

test('back from the provider the scan is restored, saved, opened, and sessionStorage is cleared', async ({ page }) => {
  await page.route(HS, r => r.fulfill({ status: 200, body: '{}' }));
  await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  // The provider sign-in sets the session cookie and sends the visitor back to /?scan=report: stub that trip, signed in.
  await page.unroute('**/api/**');
  const back = await stubApi(page, { signedIn: true });
  await page.route('**/api/auth/google/start*', (r) => r.fulfill({ status: 302, headers: { location: '/?scan=report' } }));
  await page.getByRole('link', { name: 'Google' }).click();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  expect(back.save).toHaveLength(1);
  expect(back.save[0].items[0].fileName).toBe('demo-1-before.json');
  expect(await page.evaluate(() => sessionStorage.getItem('datonum:pending-scan'))).toBeNull();
  expect(page.url()).not.toContain('scan=');
  expect(back.anon).toHaveLength(0); // restoring is not a new scan result
});

test('nothing secret leaves the page', async ({ page }) => {
  // Changed from the plan's verbatim test (controller ruling): the fixture has an AI node with a
  // hotspot, so the email step exists, and the check waits until the request was made.
  const bodies: string[] = []; await page.route(HS, r => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/ai-with-secrets.json');
  await page.getByLabel('Work email').fill('ros@example.com'); await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByLabel('Digit 1')).toBeVisible();
  // Before the code is confirmed nothing but numbers has left: no workflow save, no HubSpot post.
  expect(calls.save).toHaveLength(0); expect(bodies).toHaveLength(0);
  await digits(page, '123456');
  await expect.poll(() => bodies.length).toBe(1);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(1);
  // The saved workflow is the sanitized one.
  expect(calls.save).toHaveLength(1);
  expect(bodies.join() + calls.all.join()).not.toMatch(/sk-test-123|Bearer abc|hook-path-xyz/);
});

// Controller additions

test('sub-workflow file shows the calm sub-workflow result', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/sub-workflow.json');
  const block = page.locator('scan-block');
  await expect(block).toHaveAttribute('data-state', 'result');
  await expect(block).toContainText('AI may run in a sub-workflow');
  await expect(block).toContainText('Scan that workflow file too.');
  await expect(block).not.toContainText('No AI nodes');
});

test('three files with one credentials export: 2 of 3 files scanned', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-3-before.json', 'tests/fixtures/credentials.json']);
  await expect(page.locator('scan-block')).toContainText('2 of 3 files scanned');
  await expect(page.locator('scan-block')).toContainText('Not an n8n workflow file. Skipped.');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
});

test('the accuracy note is visible on a result', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByText(
    "The scan reads your workflow's settings, not your bills, so it can miss something or flag a node that is fine. We check every hotspot against your real runs before the fix.",
  )).toBeVisible();
});

test('no horizontal scroll on a result at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-2-before.json', 'tests/fixtures/credentials.json']);
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

// Further behaviour from the brief and the boards

test('calm results have no email step and a primary "Scan another workflow"', async ({ page }) => {
  for (const f of ['with-secrets.json', 'demo-1-after.json', 'sub-workflow.json']) {
    await page.goto('/'); await page.setInputFiles('input[type=file]', `tests/fixtures/${f}`);
    await expect(page.locator('scan-block')).toHaveAttribute('data-state', 'result');
    await expect(page.getByLabel('Work email')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Scan another workflow' })).toHaveClass(/\bbp\b/);
  }
});

test('duplicates in a batch read as already scanned', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-1-before.json', 'tests/fixtures/credentials.json']);
  await expect(page.locator('scan-block')).toContainText('2 of 3 files scanned');
  await expect(page.locator('scan-block')).toContainText('Already scanned.');
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
});

test('a malformed workflow does not leave the block scanning', async ({ page }) => {
  await page.goto('/');
  const bad = JSON.stringify({ nodes: [{ name: 'T', type: 'n8n-nodes-base.scheduleTrigger', parameters: { rule: { interval: 5 } } }, { name: 'M', type: 'n8n-nodes-base.httpRequest', parameters: { url: 'https://api.openai.com/v1' } }], connections: { T: { main: [[{ node: 'M' }]] }, X: null } });
  await page.setInputFiles('input[type=file]', { name: 'odd.json', mimeType: 'application/json', buffer: Buffer.from(bad) });
  await expect(page.locator('scan-block')).toHaveAttribute('data-state', 'error');
  await expect(page.getByRole('alert')).toContainText('This isn’t an n8n workflow file');
});

test('workflows added after the code are saved straight away, the session is live', async ({ page }) => {
  // Changed with the flow: the code step creates a session, so later files skip the email.
  const bodies: string[] = [];
  await page.route(HS, r => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await confirm(page);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-before.json');
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  await expect(page.getByTestId('workflow-row').nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByLabel('Work email')).toHaveCount(0);
  await expect(page.getByTestId('hotspot-card')).toHaveCount(1);
  await expect.poll(() => bodies.length).toBe(2);
  expect(JSON.parse(bodies[1]).fields).toContainEqual({ objectTypeId: '0-1', name: 'scan_workflows', value: '2' });
  expect(calls.save).toHaveLength(2);
  await page.getByTestId('workflow-row').nth(0).click();
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
});

test('broken JSON and too-large files show their errors with "Choose another file"', async ({ page }) => {
  const chooser = new Promise((resolve) => page.once('filechooser', resolve));
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/broken.json');
  await expect(page.locator('scan-block')).toHaveAttribute('data-state', 'error');
  await expect(page.getByRole('alert')).toContainText('We couldn’t read this file');
  await page.setInputFiles('input[type=file]', { name: 'huge.json', mimeType: 'application/json', buffer: Buffer.alloc(5 * 1024 * 1024 + 10, 32) });
  await expect(page.getByRole('alert')).toContainText('This file is too large');
  await expect(page.getByRole('alert')).toContainText('The limit is 5 MB per file.');
  await page.getByRole('button', { name: 'Choose another file' }).click();
  await chooser;
});

test('clicking a workflow row switches the node list', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/demo-3-before.json']);
  const rows = page.getByTestId('workflow-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('node-list')).toContainText('Triage agent');
  await rows.nth(1).click();
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('node-list')).toContainText('Every 1 minute');
  await expect(page.getByTestId('node-list')).not.toContainText('Triage agent');
});

test('hotspot details stay locked before the email', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toBeVisible();
  // the fix text of the large-model rule must not be on the page yet
  await expect(page.locator('scan-block')).not.toContainText('Use a small model such as gpt-5-mini');
  await expect(page.locator('scan-block')).not.toContainText('What to change');
});

test('a failed code request shows an alert and keeps the details locked', async ({ page }) => {
  // Changed with the flow: the email step now asks for a code, so the failure is the code request's.
  await stubApi(page);
  await page.route('**/api/auth/code', r => r.fulfill({ status: 502, contentType: 'application/json', body: '{"error":"mail_failed"}' }));
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('  ros@example.com  ');
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByRole('alert')).toHaveText('We couldn’t send the email. Try again in a minute, or continue with Google or Microsoft.');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
  await expect(page.locator('scan-block')).not.toContainText('What to change');
});

test('a network failure on the code request gives a retry message and keeps the details locked', async ({ page }) => {
  await stubApi(page);
  await page.route('**/api/auth/code', r => r.abort('failed'));
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('ros@example.com');
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByRole('alert')).toHaveText('We couldn’t reach the server. Check your connection and try again.');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(0);
});

test('the email is trimmed and only the summary goes to HubSpot, after the code', async ({ page }) => {
  const bodies: string[] = [];
  await page.route(HS, r => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
  const calls = await stubApi(page);
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('  ros@example.com ');
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await digits(page, '123456');
  await expect(page.getByTestId('hotspot-card')).toHaveCount(3);
  expect(calls.code).toEqual([{ email: 'ros@example.com', purpose: 'sign-in' }]);
  await expect.poll(() => bodies.length).toBe(1);
  const body = JSON.parse(bodies[0]);
  const fields = Object.fromEntries(body.fields.map((f: { name: string; value: string }) => [f.name, f.value]));
  expect(fields).toEqual({ email: 'ros@example.com', scan_workflows: '1', scan_ai_nodes: '3', scan_sizes: 'M', scan_rules: 'large-model,many-tools,tool-push' });
  expect(bodies[0]).not.toMatch(/Triage agent|demo-1-before|lookup_customer/);
});

test('an invalid email shows an alert without sending', async ({ page }) => {
  let sent = 0;
  await page.route(HS, r => { sent++; r.fulfill({ status: 200, body: '{}' }); });
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await page.getByLabel('Work email').fill('not-an-email');
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByRole('alert')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Enter your work email, for example you@company.com.');
  expect(sent).toBe(0);
});

for (const key of ['Enter', ' ']) {
  test(`keyboard: the drop zone opens the picker with ${key === ' ' ? 'Space' : key}`, async ({ page }) => {
    // Listen before the page loads: Playwright turns on file-chooser interception when the
    // first listener is added, and a chooser opened before that is missed.
    const chooser = new Promise<import('@playwright/test').FileChooser>((resolve) => page.once('filechooser', resolve));
    await page.goto('/');
    const zone = page.locator('[data-drop]');
    await zone.focus();
    await expect(zone).toBeFocused();
    await page.keyboard.press(key);
    await (await chooser).setFiles('tests/fixtures/demo-1-before.json');
    await expect(page.getByTestId('scan-summary')).toContainText('3 cost hotspots');
  });
}

test('drag-over highlights the block', async ({ page }) => {
  await page.goto('/');
  const block = page.locator('scan-block');
  const dt = await page.evaluateHandle(() => { const d = new DataTransfer(); d.items.add(new File(['{}'], 'a.json', { type: 'application/json' })); return d; });
  await page.locator('[data-drop]').dispatchEvent('dragenter', { dataTransfer: dt });
  await expect(block).toHaveAttribute('data-state', 'dragging');
  await expect(block).toContainText('Drop to scan');
  await page.locator('[data-drop]').dispatchEvent('dragleave', { dataTransfer: dt });
  await expect(block).toHaveAttribute('data-state', 'idle');
});

test('dropping a file scans it', async ({ page }) => {
  await page.goto('/');
  const text = (await import('node:fs')).readFileSync('tests/fixtures/demo-3-before.json', 'utf8');
  const dt = await page.evaluateHandle((t) => { const d = new DataTransfer(); d.items.add(new File([t], 'content-digest.json', { type: 'application/json' })); return d; }, text);
  await page.locator('[data-drop]').dispatchEvent('dragenter', { dataTransfer: dt });
  await page.locator('[data-drop]').dispatchEvent('drop', { dataTransfer: dt });
  await expect(page.getByTestId('scan-summary')).toContainText('1 cost hotspot');
  await expect(page.getByTestId('scan-summary')).toContainText('$199');
});

test('only theme and currency are stored', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-1-before.json');
  await expect(page.getByTestId('scan-summary')).toBeVisible();
  const keys = await page.evaluate(() => [Object.keys(localStorage), Object.keys(sessionStorage)]);
  expect(keys[0].filter((k) => k !== 'theme' && k !== 'currency')).toEqual([]);
  expect(keys[1]).toEqual([]);
});

test.describe('touch devices', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test('offer to email the link', async ({ page }) => {
    const bodies: string[] = [];
    await page.route(HS, r => { bodies.push(r.request().postData() || ''); r.fulfill({ status: 200, body: '{}' }); });
    await page.goto('/');
    await page.getByRole('button', { name: 'Not at your computer? Email me the link' }).click();
    await page.getByLabel('Your email').fill('ros@example.com');
    await page.getByRole('button', { name: 'Email me the link', exact: true }).click();
    await expect(page.locator('scan-block')).toContainText('We’ll email you the link');
    expect(JSON.parse(bodies[0]).fields).toContainEqual({ objectTypeId: '0-1', name: 'scan_request', value: 'link' });
  });
});

test('no email-me-the-link offer on a desktop pointer', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Not at your computer? Email me the link' })).toBeHidden();
});

test('a workflow with an n8n id dropped twice is one row', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/gemini-classifier.json', 'tests/fixtures/gemini-classifier.json']);
  await expect(page.getByTestId('workflow-row')).toHaveCount(1);
  await expect(page.getByTestId('workflow-row')).toContainText('1 cost hotspot');
});

test('an edited re-export with the same n8n id updates its row in place', async ({ page }) => {
  const edited = JSON.parse((await import('node:fs')).readFileSync('tests/fixtures/gemini-classifier.json', 'utf8'));
  edited.nodes[0].name = 'Every minute';
  edited.nodes[0].parameters.rule.interval[0] = { field: 'minutes', minutesInterval: 1 };
  edited.connections = { 'Every minute': edited.connections['Every hour'], Gemini: edited.connections.Gemini };
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/gemini-classifier.json']);
  const rows = page.getByTestId('workflow-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toContainText('1 cost hotspot');
  await rows.nth(0).click();
  await page.setInputFiles('input[type=file]', { name: 'gemini-classifier.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(edited)) });
  await expect(rows.nth(1)).toContainText('2 cost hotspots');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(1)).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('node-list')).toContainText('Every minute');
  await expect(page.getByTestId('node-list')).not.toContainText('Every hour');
  await expect(page.locator('scan-block')).not.toContainText('Already scanned.');
});

test('a calm result with a note shows the "Check:" line and says so', async ({ page }) => {
  // demo-3-after keeps a seen-list in static data, so it has no note; calm-with-note is demo-3-after
  // without that check (demo-1-after and demo-2-after have a note too).
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/calm-with-note.json');
  const block = page.locator('scan-block');
  await expect(block).toHaveAttribute('data-state', 'result');
  await expect(block).toContainText('none of the six patterns showed up');
  await expect(block).toContainText('The scan can’t see inside one step, so check the note below.');
  await expect(page.getByTestId('scan-check')).toHaveCount(1);
  await expect(page.getByTestId('scan-check')).toContainText('Check:');
  await expect(page.getByTestId('scan-check')).toContainText('Check that each run passes only new items.');
});

test('the node list shows a "Check:" line for a note, next to rows with hotspots', async ({ page }) => {
  await page.goto('/');
  await page.setInputFiles('input[type=file]', ['tests/fixtures/demo-1-before.json', 'tests/fixtures/calm-with-note.json']);
  await expect(page.getByTestId('workflow-row')).toHaveCount(2);
  // demo-1-before: hotspots, plus a note on the Code node that picks the tickets
  await expect(page.getByTestId('node-list').getByTestId('scan-check')).toHaveCount(1);
  await expect(page.getByTestId('node-list').locator('li', { hasText: 'Pick 3 tickets' })).toContainText('Check:');
  await page.getByTestId('workflow-row').nth(1).click();
  await expect(page.getByTestId('workflow-row').nth(1)).toContainText('No cost hotspots');
  await expect(page.getByTestId('node-list').getByTestId('scan-check')).toHaveCount(1);
  await expect(page.getByTestId('node-list').locator('li', { hasText: 'Fetch feed' }))
    .toContainText('Check: a Code or HTTP node feeds the model on a schedule');
});

test('a calm result without a note keeps the board text only', async ({ page }) => {
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-after.json');
  await expect(page.locator('scan-block')).toContainText('none of the six patterns showed up');
  await expect(page.locator('scan-block')).not.toContainText('check the note below');
  await expect(page.getByTestId('scan-check')).toHaveCount(0);
});

test('the calm result counts AI nodes the way the size does', async ({ page }) => {
  // demo-3-after: one AI step plus its chat model is 2 AI nodes (size S), not 1.
  await page.goto('/'); await page.setInputFiles('input[type=file]', 'tests/fixtures/demo-3-after.json');
  await expect(page.locator('scan-block')).toContainText('It has 2 AI nodes');
});
