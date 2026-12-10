import { expect, type Page } from '@playwright/test';

const USER = { id: 'u1', email: 'ros@example.com', name: null, company: null };

export type Calls = { anon: any[]; code: any[]; verify: any[]; save: any[]; all: string[] };
/** astro preview has no Worker: stub the /api calls the scan makes. `signedIn` answers /api/auth/me with a session. */
export async function stubApi(page: Page, o: { signedIn?: boolean; saveError?: { status: number; error: string } } = {}): Promise<Calls> {
  const calls: Calls = { anon: [], code: [], verify: [], save: [], all: [] };
  await page.route('**/api/**', (r) => {
    const req = r.request();
    const path = new URL(req.url()).pathname;
    const body = req.postData() || '';
    calls.all.push(`${req.method()} ${path} ${body}`);
    const json = (status: number, data: unknown) => r.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/api/auth/me') return o.signedIn ? json(200, { user: USER }) : json(401, { error: 'signed_out' });
    if (path === '/api/auth/code') { calls.code.push(JSON.parse(body)); return json(202, { resendAfter: 30 }); }
    if (path === '/api/auth/verify') {
      const b = JSON.parse(body); calls.verify.push(b);
      return b.code === '123456' ? json(200, { user: { ...USER, email: b.email }, created: false }) : json(400, { error: 'wrong_code' });
    }
    if (path === '/api/workflows') { calls.save.push(JSON.parse(body)); if (o.saveError) return json(o.saveError.status, { error: o.saveError.error }); return json(200, { saved: [], replaced: [] }); }
    if (path === '/api/scans/anonymous') { calls.anon.push(JSON.parse(body)); return r.fulfill({ status: 204 }); }
    return json(404, { error: 'not_found' });
  });
  return calls;
}
export const digits = async (page: Page, code: string) => { await page.getByLabel('Digit 1').click(); await page.keyboard.type(code); };
/** The email field, then the code step, then a right code. */
export async function confirm(page: Page, email = 'ros@example.com') {
  await page.getByLabel('Work email').fill(email);
  await page.getByRole('button', { name: 'Send me the full report' }).click();
  await expect(page.getByText(`Enter the code we sent to ${email} to open the full report.`)).toBeVisible();
  await digits(page, '123456');
}

