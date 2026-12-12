// Stub servers for the portal e2e (P35): stand-ins for the outside APIs, reached through the test-only `*_API_URL`
// variables (honoured only with TEST_HOOKS=1). scripts/e2e-api.mjs starts it. One HTTP server, a prefix per service:
//   /vies/check-vat-number   EU VIES REST API. The answer depends on the number:
//                              ends in 000 -> valid: false; ends in 999 -> 503 (VIES unavailable); otherwise valid: true.
//   /stripe/v1/...           Stripe API, the Checkout Session calls the API makes (createStripeFake below, Task 6):
//                              POST /v1/checkout/sessions, GET /v1/checkout/sessions/:id, POST /v1/checkout/sessions/:id/expire.
//   /stripe/pay/:id          A stand-in for the Stripe-hosted checkout page: "Pay" marks the session paid and redirects to
//                              its success_url (the session id filled in), "Cancel" goes to its cancel_url.
//   /stripe/__expire/:id     Test control: expires an open session without paying (the declined/expired return).
//   /holded/...              added by Task 7; until then it answers 404 like any other path.
// The worker tests use createStripeFake() directly as the OUTBOUND fetch, so both suites run against the same fake.
import http from 'node:http';
import { pathToFileURL } from 'node:url';

async function readJson(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body || '{}');
  } catch {
    return null;
  }
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

async function vies(req, res) {
  const b = await readJson(req);
  if (!b || typeof b.countryCode !== 'string' || typeof b.vatNumber !== 'string') return send(res, 400, { errorWrappers: [{ error: 'INVALID_INPUT' }] });
  if (b.vatNumber.endsWith('999')) return send(res, 503, { errorWrappers: [{ error: 'MS_UNAVAILABLE' }] });
  const valid = !b.vatNumber.endsWith('000');
  send(res, 200, {
    countryCode: b.countryCode,
    vatNumber: b.vatNumber,
    requestDate: new Date().toISOString(),
    valid,
    name: valid ? 'Example Company' : '---',
    address: valid ? 'Example Street 1' : '---',
  });
}

/* ---------------- Stripe ---------------- */

/** `a[b][0][c]=1` (the SDK's form encoding) → { a: { b: [{ c: '1' }] } }. */
export function parseStripeForm(text) {
  const out = {};
  for (const [rawKey, value] of new URLSearchParams(text)) {
    const parts = rawKey.replace(/\]/g, '').split('[');
    let node = out;
    parts.forEach((p, i) => {
      const last = i === parts.length - 1;
      const nextIsIndex = !last && /^\d+$/.test(parts[i + 1]);
      if (last) node[p] = value;
      else node = node[p] ??= nextIsIndex ? [] : {};
    });
  }
  return out;
}

const stripeJson = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'request-id': 'req_fake' } });
const stripeError = (status, type, code, message) => stripeJson(status, { error: { type, ...(code ? { code } : {}), message } });

/**
 * An in-memory Stripe for the Checkout Session calls. `fetch(url, init)` answers like api.stripe.com (any origin; paths from
 * /v1/); `publicBase` is where the fake checkout page lives (its `url`). Tax: each line's tax rates must be in `taxRates`
 * (id → exclusive percent, or `{ percentage, inclusive: true }`); exclusive tax is rounded per line, as Stripe does, so
 * `amount_total` = Σ (amount + round(amount × rate)); inclusive tax is already in the amount, so it adds nothing.
 * Idempotency keys are honoured as Stripe does: the same key with the same parameters replays the first answer, the same key
 * with other parameters is a 400 idempotency_error. `requests` logs every call; `failNext(kind)` makes the next call of that
 * kind ('create' | 'retrieve' | 'expire') answer 500.
 */
/** @param {{ publicBase?: string, taxRates?: Record<string, number | { percentage: number, inclusive: true }> }} [options] */
export function createStripeFake({ publicBase = 'https://checkout.stripe.test', taxRates = { txr_test_es: 21 } } = {}) {
  const sessions = new Map();
  const idem = new Map();
  const requests = [];
  const failing = new Set();
  const hooks = new Map();
  let n = 0;

  function createSession(params) {
    const lines = Array.isArray(params.line_items) ? params.line_items : [];
    let subtotal = 0;
    let total = 0;
    let currency = null;
    for (const l of lines) {
      const pd = l.price_data ?? {};
      const amount = Number(pd.unit_amount) * Number(l.quantity ?? 1);
      if (!Number.isInteger(amount) || amount < 0) return stripeError(400, 'invalid_request_error', 'parameter_invalid_integer', 'Invalid unit_amount');
      currency ??= pd.currency;
      if (pd.currency !== currency) return stripeError(400, 'invalid_request_error', null, 'Currencies differ');
      let tax = 0;
      for (const id of l.tax_rates ?? []) {
        if (!(id in taxRates)) return stripeError(400, 'invalid_request_error', 'resource_missing', 'No such tax rate');
        const rate = taxRates[id];
        if (typeof rate === 'number') tax += Math.round((amount * rate) / 100);
      }
      subtotal += amount;
      total += amount + tax;
    }
    n += 1;
    const id = `cs_test_${String(n).padStart(4, '0')}${Math.random().toString(36).slice(2, 8)}`;
    const session = {
      id,
      object: 'checkout.session',
      mode: params.mode,
      status: 'open',
      payment_status: 'unpaid',
      amount_subtotal: subtotal,
      amount_total: total,
      currency,
      client_reference_id: params.client_reference_id ?? null,
      customer_email: params.customer_email ?? null,
      metadata: params.metadata ?? {},
      success_url: params.success_url,
      cancel_url: params.cancel_url,
      expires_at: params.expires_at ? Number(params.expires_at) : Math.floor(Date.now() / 1000) + 86_400,
      payment_intent: null,
      url: `${publicBase}/pay/${id}`,
    };
    sessions.set(id, session);
    return stripeJson(200, session);
  }

  async function fetch(input, init = {}) {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?(\/v1\/)/, '/v1/');
    const body = req.method === 'GET' ? '' : await req.text();
    const params = parseStripeForm(body);
    const key = req.headers.get('idempotency-key');
    const auth = req.headers.get('authorization') ?? '';
    const kind = req.method === 'POST' && path === '/v1/checkout/sessions' ? 'create'
      : req.method === 'GET' && /^\/v1\/checkout\/sessions\/[^/]+$/.test(path) ? 'retrieve'
      : req.method === 'POST' && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(path) ? 'expire' : 'other';
    requests.push({ method: req.method, path, kind, idempotencyKey: kind === 'create' ? key : null, params });
    if (!/^Bearer sk_/.test(auth)) return stripeError(401, 'invalid_request_error', null, 'Invalid API Key provided');
    const hook = hooks.get(kind);
    if (hook) {
      hooks.delete(kind);
      hook(params, path);
    }
    if (failing.has(kind)) {
      failing.delete(kind);
      return stripeError(500, 'api_error', null, 'Something went wrong');
    }
    if (kind === 'create') {
      if (key && idem.has(key)) {
        const prior = idem.get(key);
        if (prior.body !== body) return stripeError(400, 'idempotency_error', null, 'Keys for idempotent requests can only be used with the same parameters they were first used with.');
        return stripeJson(200, sessions.get(prior.id));
      }
      const res = createSession(params);
      if (res.status === 200 && key) idem.set(key, { body, id: (await res.clone().json()).id });
      return res;
    }
    const id = decodeURIComponent(path.split('/')[4] ?? '');
    const s = sessions.get(id);
    if (kind === 'retrieve') return s ? stripeJson(200, s) : stripeError(404, 'invalid_request_error', 'resource_missing', 'No such checkout.session');
    if (kind === 'expire') {
      if (!s) return stripeError(404, 'invalid_request_error', 'resource_missing', 'No such checkout.session');
      if (s.status !== 'open') return stripeError(400, 'invalid_request_error', null, 'Only Checkout Sessions with a status of open can be expired.');
      s.status = 'expired';
      return stripeJson(200, s);
    }
    return stripeError(404, 'invalid_request_error', null, 'Unrecognized request URL');
  }

  return {
    fetch,
    sessions,
    requests,
    taxRates,
    /** The next call of this kind answers 500. */
    failNext(kind) {
      failing.add(kind);
    },
    /** Runs `fn` once, just before the next call of this kind is handled (a race in Stripe's own state). */
    before(kind, fn) {
      hooks.set(kind, fn);
    },
    /** Pays an open session (as the customer finishing the checkout page would). */
    pay(id) {
      const s = sessions.get(id);
      if (!s || s.status !== 'open') return null;
      Object.assign(s, { status: 'complete', payment_status: 'paid', payment_intent: `pi_${id.slice(3)}` });
      return s;
    },
    /** Expires an open session without payment. */
    expire(id) {
      const s = sessions.get(id);
      if (!s || s.status !== 'open') return null;
      s.status = 'expired';
      return s;
    },
    /** Overwrites fields of a stored session (a test that needs another amount, currency or reference). */
    set(id, patch) {
      const s = sessions.get(id);
      if (s) Object.assign(s, patch);
      return s ?? null;
    },
    reset() {
      sessions.clear();
      idem.clear();
      requests.length = 0;
      failing.clear();
      hooks.clear();
    },
  };
}

const escHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The fake checkout page and its controls, under /stripe on the stub server. */
async function stripePages(fake, req, res, path) {
  const pay = /^\/pay\/([^/]+)$/.exec(path);
  const done = /^\/__pay\/([^/]+)$/.exec(path);
  const expire = /^\/__expire\/([^/]+)$/.exec(path);
  if (req.method === 'GET' && pay) {
    const s = fake.sessions.get(pay[1]);
    if (!s) return send(res, 404, { error: 'not_found' });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(`<!doctype html><title>Fake Stripe Checkout</title><h1>Fake Stripe Checkout</h1>
      <p data-amount>${escHtml(s.amount_total)} ${escHtml(s.currency)}</p>
      <a href="/stripe/__pay/${escHtml(s.id)}">Pay</a> <a href="${escHtml(s.cancel_url)}">Cancel</a>`);
  }
  if (req.method === 'GET' && done) {
    const s = fake.pay(done[1]);
    if (!s) return send(res, 409, { error: 'not_open' });
    res.writeHead(303, { location: s.success_url.replace('{CHECKOUT_SESSION_ID}', s.id) });
    return res.end();
  }
  if (req.method === 'POST' && expire) {
    const s = fake.expire(expire[1]);
    return s ? send(res, 200, { id: s.id, status: s.status }) : send(res, 409, { error: 'not_open' });
  }
  // The API surface: hand the request to the fake as a fetch Request.
  let body = '';
  for await (const chunk of req) body += chunk;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const answer = await fake.fetch(new Request(`http://stub${path}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body }));
  res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json', 'request-id': 'req_fake' });
  res.end(await answer.text());
}

/** Starts the stubs on `port` (0 = any free port). Resolves to the base URL and a close function. */
export function startStubs({ port = 0, host = '127.0.0.1', stripeTaxRates = { txr_e2e_es: 21 } } = {}) {
  let fake = null;
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname;
    if (req.method === 'POST' && path === '/vies/check-vat-number') return void vies(req, res);
    if (fake && path.startsWith('/stripe/')) return void stripePages(fake, req, res, path.slice('/stripe'.length));
    send(res, 404, { error: 'not_found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const url = `http://${host}:${typeof addr === 'object' && addr ? addr.port : port}`;
      fake = createStripeFake({ publicBase: `${url}/stripe`, taxRates: stripeTaxRates });
      resolve({
        url,
        stripe: fake,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startStubs({ port: Number(process.env.STUB_PORT) || 8789 });
  console.log(`stubs listening on ${s.url}`);
}
