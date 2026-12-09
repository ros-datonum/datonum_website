import { buildPayload, hubspotHosts, submitScanLead, submitCustomRequest } from '../../src/lib/hubspot';
import { acceptedCategories, hubspotUtk } from '../../src/lib/consentState';

const summary = { workflows: 1, aiNodes: 3, sizes: 'M', rules: 'large-model,many-tools' };
const page = { uri: 'https://datonum.com/', name: 'Home' };

function stubEnv() {
  vi.stubEnv('PUBLIC_HUBSPOT_PORTAL_ID', '123');
  vi.stubEnv('PUBLIC_HUBSPOT_SCAN_FORM', 'scan-guid');
  vi.stubEnv('PUBLIC_HUBSPOT_CUSTOM_FORM', 'custom-guid');
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('payload has only the allowed fields', () => {
  const p = buildPayload({ email: 'a@b.co', scan_workflows: '1', scan_ai_nodes: '3', scan_sizes: 'M', scan_rules: 'large-model,many-tools', secret: 'x', firstname: '' }, page);
  expect(p.fields.map((f) => f.name).sort()).toEqual(['email', 'scan_ai_nodes', 'scan_rules', 'scan_sizes', 'scan_workflows']);
  expect(p.context).toEqual({ pageUri: page.uri, pageName: page.name });
});

test('rejects an invalid email before sending', async () => {
  stubEnv();
  const f = vi.fn();
  vi.stubGlobal('fetch', f);
  expect(await submitScanLead('nope', summary, page)).toBe('invalid');
  expect(await submitScanLead('a@b@c.co', summary, page)).toBe('invalid');
  expect(f).not.toHaveBeenCalled();
});

test('missing env returns error without fetch', async () => {
  vi.stubEnv('PUBLIC_HUBSPOT_PORTAL_ID', '');
  vi.stubEnv('PUBLIC_HUBSPOT_SCAN_FORM', '');
  const f = vi.fn();
  vi.stubGlobal('fetch', f);
  expect(await submitScanLead('a@b.co', summary, page)).toBe('error');
  expect(f).not.toHaveBeenCalled();
});

test('valid scan lead posts to the right URL with allowed fields', async () => {
  stubEnv();
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', f);
  expect(await submitScanLead('a@b.co', summary, page)).toBe('ok');
  const [url, init] = f.mock.calls[0];
  expect(url).toBe('https://api.hsforms.com/submissions/v3/integration/submit/123/scan-guid');
  expect(init.method).toBe('POST');
  const body = JSON.parse(init.body);
  expect(body.fields.every((x: any) => x.objectTypeId === '0-1')).toBe(true);
  expect(body.fields.map((x: any) => x.name).sort()).toEqual(['email', 'scan_ai_nodes', 'scan_rules', 'scan_sizes', 'scan_workflows']);
  expect(body.fields.find((x: any) => x.name === 'scan_ai_nodes').value).toBe('3');
  expect(body.context).toEqual({ pageUri: page.uri, pageName: page.name });
  expect(body.hutk).toBeUndefined();
});

test('non-2xx and thrown fetch give error', async () => {
  stubEnv();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 400 }));
  expect(await submitScanLead('a@b.co', summary, page)).toBe('error');
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('net')));
  expect(await submitScanLead('a@b.co', summary, page)).toBe('error');
});

test('null summary sends email and scan_request only', async () => {
  stubEnv();
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', f);
  expect(await submitScanLead('a@b.co', null, page)).toBe('ok');
  const body = JSON.parse(f.mock.calls[0][1].body);
  expect(body.fields.map((x: any) => [x.name, x.value]).sort()).toEqual([['email', 'a@b.co'], ['scan_request', 'link']]);
});

test('custom request maps names correctly', async () => {
  stubEnv();
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', f);
  const r = await submitCustomRequest(
    { name: 'Ann', email: 'a@b.co', company: 'Acme', workflows: '12', largestAiNodes: '20', message: 'Hi' },
    summary,
  );
  expect(r).toBe('ok');
  const [url, init] = f.mock.calls[0];
  expect(url).toBe('https://api.hsforms.com/submissions/v3/integration/submit/123/custom-guid');
  const body = JSON.parse(init.body);
  const m = Object.fromEntries(body.fields.map((x: any) => [x.name, x.value]));
  expect(m).toEqual({
    firstname: 'Ann', email: 'a@b.co', company: 'Acme', scan_workflows_declared: '12', scan_largest_ai_nodes: '20', message: 'Hi',
    scan_workflows: '1', scan_ai_nodes: '3', scan_sizes: 'M', scan_rules: 'large-model,many-tools',
  });
  expect(body.context.pageName).toBe('Custom size request');
});

test('an EU portal posts to api-eu1.hsforms.com', async () => {
  stubEnv();
  vi.stubEnv('PUBLIC_HUBSPOT_REGION', 'eu1');
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', f);
  expect(await submitScanLead('a@b.co', summary, page)).toBe('ok');
  expect(f.mock.calls[0][0]).toBe('https://api-eu1.hsforms.com/submissions/v3/integration/submit/123/scan-guid');
});

test('region hosts: na1 is the default, eu1 uses the EU hosts', () => {
  expect(hubspotHosts(undefined)).toEqual({ forms: 'https://api.hsforms.com', scripts: 'js.hs-scripts.com' });
  expect(hubspotHosts('na1')).toEqual({ forms: 'https://api.hsforms.com', scripts: 'js.hs-scripts.com' });
  expect(hubspotHosts('EU1')).toEqual({ forms: 'https://api-eu1.hsforms.com', scripts: 'js-eu1.hs-scripts.com' });
});

const consentCookie = (categories: string[]) =>
  `cc_cookie=${encodeURIComponent(JSON.stringify({ categories, revision: 0 }))}`;

test('hutk goes with the submission only after marketing consent', async () => {
  stubEnv();
  const f = vi.fn().mockResolvedValue({ ok: true, status: 200 });
  vi.stubGlobal('fetch', f);
  const utk = 'hubspotutk=0123456789abcdef0123456789abcdef';
  vi.stubGlobal('document', { cookie: `${consentCookie(['necessary', 'marketing'])}; ${utk}` });
  await submitScanLead('a@b.co', summary, page);
  expect(JSON.parse(f.mock.calls[0][1].body).context.hutk).toBe('0123456789abcdef0123456789abcdef');

  for (const cookie of [`${consentCookie(['necessary', 'analytics'])}; ${utk}`, utk, `cc_cookie=broken; ${utk}`]) {
    f.mockClear();
    vi.stubGlobal('document', { cookie });
    await submitScanLead('a@b.co', summary, page);
    expect(JSON.parse(f.mock.calls[0][1].body).context.hutk).toBeUndefined();
  }
});

test('consent cookie parsing', () => {
  expect(acceptedCategories('')).toEqual([]);
  expect(acceptedCategories(consentCookie(['necessary']))).toEqual(['necessary']);
  expect(acceptedCategories(`cc_cookie=${JSON.stringify({ categories: ['marketing'] })}`)).toEqual(['marketing']);
  expect(hubspotUtk(`${consentCookie(['marketing'])}; hubspotutk=bad"value`)).toBeUndefined();
});
