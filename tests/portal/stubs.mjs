// Stub servers for the portal e2e (P35): stand-ins for the outside APIs, reached through the test-only `*_API_URL`
// variables (honoured only with TEST_HOOKS=1). scripts/e2e-api.mjs starts it. One HTTP server, a prefix per service:
//   /vies/check-vat-number   EU VIES REST API. The answer depends on the number:
//                              ends in 000 -> valid: false; ends in 999 -> 503 (VIES unavailable); otherwise valid: true.
//                              With a requester (requesterMemberStateCode, requesterNumber: DATONUM_VAT_ID set) the answer
//                              carries a consultation number in requestIdentifier; without one it is an empty string.
//   /stripe/v1/...           Stripe API, the Checkout Session calls the API makes (createStripeFake below, Task 6):
//                              POST /v1/checkout/sessions, GET /v1/checkout/sessions/:id, POST /v1/checkout/sessions/:id/expire,
//                              and POST /v1/refunds (Task 11).
//   /stripe/pay/:id          A stand-in for the Stripe-hosted checkout page: "Pay" marks the session paid and redirects to
//                              its success_url (the session id filled in), "Cancel" goes to its cancel_url.
//   /stripe/__expire/:id     Test control: expires an open session without paying (the declined/expired return).
//   /stripe/__refund-status/:id/failed|succeeded   Test control: POST sets a refund's status (a refund that failed after Stripe took it).
//   /github/repos/:owner/:repo/actions/workflows/:file/dispatches
//                            GitHub's workflow dispatch (Task 6 of plan 4): answers 204 and records { path, authorization, body }
//                              in `github.calls`; `github.status` (default 204) sets the answer for a test of a failed request.
//   /github/__calls          Test control for an e2e process that cannot import this module: GET lists the recorded calls, POST
//                              { status } sets the answer (204 by default) and clears the list.
//   /holded/api/v2/...       Holded API v2, the calls worker/lib/holded.ts makes (createHoldedFake below, Task 7): contacts,
//                              invoices (create as a draft, approve, get, payments, pdf) and credit notes.
// The worker tests use createStripeFake() and createHoldedFake() directly as the OUTBOUND fetch, so both suites run against
// the same fakes. signStripePayload() signs a webhook body as Stripe does (the `Stripe-Signature` header).
import { createHmac } from 'node:crypto';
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

let viesRequests = 0;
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
    requestIdentifier: typeof b.requesterNumber === 'string' && b.requesterNumber ? `WAPIAAAAW${String(++viesRequests).padStart(7, '0')}` : '',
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
 * kind ('create' | 'retrieve' | 'expire' | 'refund') answer 500; `loseNext(kind)` does the work first and then answers 500
 * (the answer lost on the way back).
 * Refunds (Task 11): `POST /v1/refunds { payment_intent, amount? }` against what the paid session of that payment intent
 * charged; more than is left is a 400 invalid_request_error. `refunds` holds every refund; `refundOutside(pi, amount)` is one
 * made in the Stripe dashboard (no API call of ours; `metadata` stands in for one of ours whose answer was lost long ago);
 * `GET /v1/refunds?payment_intent=` lists them, newest first; `charge(pi)` is the Charge as a `charge.refunded` event carries it.
 */
/** @param {{ publicBase?: string, taxRates?: Record<string, number | { percentage: number, inclusive: true }> }} [options] */
export function createStripeFake({ publicBase = 'https://checkout.stripe.test', taxRates = { txr_test_es: 21 } } = {}) {
  const sessions = new Map();
  const idem = new Map();
  const requests = [];
  const failing = new Set();
  const losing = new Set();
  const hooks = new Map();
  const refunds = new Map();
  let n = 0;
  let r = 0;

  /** The paid session of a payment intent, and what is refunded on it so far. */
  const paidBy = (pi) => [...sessions.values()].find((s) => s.payment_intent === pi && s.payment_status === 'paid') ?? null;
  const refundedOn = (pi) => [...refunds.values()].filter((x) => x.payment_intent === pi && x.status === 'succeeded').reduce((a, x) => a + x.amount, 0);

  function makeRefund(pi, amount, metadata = {}) {
    const s = paidBy(pi);
    if (!s) return stripeError(400, 'invalid_request_error', 'resource_missing', 'No such payment_intent');
    const left = s.amount_total - refundedOn(pi);
    const amt = amount === undefined ? left : Number(amount);
    if (!Number.isInteger(amt) || amt <= 0) return stripeError(400, 'invalid_request_error', 'parameter_invalid_integer', 'Invalid amount');
    if (left <= 0) return stripeError(400, 'invalid_request_error', 'charge_already_refunded', 'Charge has already been refunded.');
    if (amt > left) return stripeError(400, 'invalid_request_error', 'amount_too_large', 'Refund amount is greater than unrefunded amount on charge');
    const id = `re_test_${String(++r).padStart(4, '0')}`;
    const refund = { id, object: 'refund', amount: amt, currency: s.currency, payment_intent: pi, charge: `ch_${pi.slice(3)}`, status: 'succeeded', metadata, created: Math.floor(Date.now() / 1000) };
    refunds.set(id, refund);
    return stripeJson(200, refund);
  }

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
      : req.method === 'POST' && /^\/v1\/checkout\/sessions\/[^/]+\/expire$/.test(path) ? 'expire'
      : req.method === 'POST' && path === '/v1/refunds' ? 'refund'
      : req.method === 'GET' && path === '/v1/refunds' ? 'refund-list' : 'other';
    requests.push({ method: req.method, path, kind, idempotencyKey: kind === 'create' || kind === 'refund' ? key : null, params });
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
    if (kind === 'refund-list') {
      const pi = url.searchParams.get('payment_intent');
      const data = [...refunds.values()].filter((x) => !pi || x.payment_intent === pi).reverse();
      return stripeJson(200, { object: 'list', data, has_more: false, url: '/v1/refunds' });
    }
    if (kind === 'refund') {
      const idemKey = key ? `refund:${key}` : null;
      if (idemKey && idem.has(idemKey)) {
        const prior = idem.get(idemKey);
        if (prior.body !== body) return stripeError(400, 'idempotency_error', null, 'Keys for idempotent requests can only be used with the same parameters they were first used with.');
        return prior.answer.clone();
      }
      const res = makeRefund(params.payment_intent, params.amount, params.metadata ?? {});
      if (idemKey && res.status === 200) idem.set(idemKey, { body, answer: res.clone() });
      if (losing.has('refund')) {
        losing.delete('refund');
        return stripeError(500, 'api_error', null, 'Something went wrong');
      }
      return res;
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
    refunds,
    /** The next call of this kind answers 500. */
    failNext(kind) {
      failing.add(kind);
    },
    /** The next call of this kind is done, then answers 500 (the answer is lost). Refunds only. */
    loseNext(kind) {
      losing.add(kind);
    },
    /** A refund made in the Stripe dashboard: no API call of ours, no idempotency key. */
    refundOutside(pi, amount, metadata = {}) {
      return makeRefund(pi, amount, metadata).json();
    },
    /** The Charge of a payment intent as `charge.refunded` carries it (amount_refunded is what Stripe refunded so far). */
    charge(pi) {
      const s = paidBy(pi);
      if (!s) return null;
      const refunded = refundedOn(pi);
      return {
        id: `ch_${pi.slice(3)}`, object: 'charge', amount: s.amount_total, amount_captured: s.amount_total, amount_refunded: refunded, currency: s.currency,
        payment_intent: pi, refunded: refunded >= s.amount_total, metadata: {}, status: 'succeeded',
      };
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
      losing.clear();
      hooks.clear();
      refunds.clear();
    },
  };
}

/* ---------------- Stripe webhook signature ---------------- */

/**
 * The `Stripe-Signature` header for `payload` (the exact body bytes) signed with the endpoint secret, as Stripe sends it and
 * as `stripe.webhooks.generateTestHeaderString` builds it: `t={unix seconds},v1={HMAC-SHA256(secret, "{t}.{payload}")}`.
 */
export function signStripePayload(payload, secret, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = createHmac('sha256', secret).update(`${timestamp}.${payload}`, 'utf8').digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/* ---------------- Holded ---------------- */

const holdedJson = (status, data) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const holdedError = (status, title) => holdedJson(status, { type: 'about:blank', title, status });
/** "690.00" or 690 → 69000 (minor units). */
const toCents = (v) => Math.round(Number(v) * 100);
const fromCents = (c) => c / 100;

/**
 * An in-memory Holded (API v2) for the calls worker/lib/holded.ts makes. `fetch(url, init)` answers like api.holded.com
 * (any origin; paths from /api/v2/). Invoices and credit notes are created as drafts with no number; approving gives the
 * next number of the series (`F260001`…). Tax per line from the line's `taxes` keys (`s_iva_21` = 21%), rounded per line in
 * cents. `requests` logs every call with its kind; `failNext(kind, { status, after })` makes the next call of that kind
 * answer `status` (default 500), after doing its work when `after` is true (the answer lost on the way back);
 * `tamper(kind, fn)` rewrites that kind's JSON answers until cleared. Kinds:
 * contact-create, contact-update, invoice-create, invoice-get, invoice-approve, invoice-pay, invoice-pdf, creditnote-create,
 * creditnote-get, creditnote-approve, creditnote-pdf.
 */
export function createHoldedFake({ taxRates = { s_iva_21: 21 } } = {}) {
  const contacts = new Map();
  const docs = new Map();
  const requests = [];
  const failing = new Map();
  /** kind → (json) => json: rewrites every JSON answer of that kind until cleared (a Holded that answers oddly). */
  const tampering = new Map();
  let ids = 0;
  let seq = 0;
  const newId = () => (++ids).toString(16).padStart(24, '0');

  function priced(items) {
    let subtotal = 0;
    let tax = 0;
    const lines = (items ?? []).map((it) => {
      const amount = Math.round(toCents(it.price) * Number(it.units ?? 1));
      const rate = (it.taxes ?? []).reduce((r, k) => r + (taxRates[k] ?? 0), 0);
      const lineTax = Math.round((amount * rate) / 100);
      subtotal += amount;
      tax += lineTax;
      return { name: it.name, description: it.description ?? null, price: Number(it.price), units: Number(it.units ?? 1), taxes: it.taxes ?? [], tax: rate, taxAmountMinor: lineTax };
    });
    return { lines, subtotal, tax, total: subtotal + tax };
  }

  function view(d) {
    const paid = d.payments.reduce((s, p) => s + p.amountMinor, 0);
    return {
      id: d.id, document_number: d.number, contact_id: d.contactId, description: d.description, date: d.date, currency: d.currency,
      subtotal: fromCents(d.subtotal), tax: fromCents(d.tax), total: fromCents(d.total), draft: d.draft, approved_at: d.approvedAt,
      status: paid >= d.total ? 'completed' : paid > 0 ? 'partial' : 'pending', payments_total: fromCents(paid), payments_pending: fromCents(Math.max(d.total - paid, 0)),
      notes: d.notes, body: d.body, lines: d.lines.map(({ taxAmountMinor: _t, ...l }) => l),
    };
  }

  async function fetch(input, init = {}) {
    const req = input instanceof Request ? input : new Request(String(input), init);
    const url = new URL(req.url);
    const path = url.pathname.replace(/^.*?(\/api\/v2\/)/, '/api/v2/');
    const text = req.method === 'GET' ? '' : await req.text();
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return holdedError(400, 'Bad request');
    }
    const m = /^\/api\/v2\/(contacts|invoices|credit-notes)(?:\/([^/]+))?(?:\/(approve|payments|pdf))?$/.exec(path);
    const group = m?.[1] === 'contacts' ? 'contact' : m?.[1] === 'invoices' ? 'invoice' : m?.[1] === 'credit-notes' ? 'creditnote' : null;
    const id = m?.[2];
    const sub = m?.[3];
    const kind = !group ? 'other'
      : group === 'contact' ? (req.method === 'POST' && !id ? 'contact-create' : req.method === 'PUT' && id ? 'contact-update' : 'other')
      : req.method === 'POST' && !id ? `${group}-create`
      : req.method === 'GET' && id && !sub ? `${group}-get`
      : req.method === 'POST' && sub === 'approve' ? `${group}-approve`
      : req.method === 'POST' && sub === 'payments' ? `${group}-pay`
      : req.method === 'GET' && sub === 'pdf' ? `${group}-pdf` : 'other';
    requests.push({ method: req.method, path, kind, body });
    if (!/^Bearer \S+/.test(req.headers.get('authorization') ?? '')) return holdedError(401, 'Invalid or missing API key');
    const fail = failing.get(kind);
    if (fail && !fail.after) {
      failing.delete(kind);
      return holdedError(fail.status, 'Something went wrong');
    }
    let answer = handle(kind, id, body);
    const t = tampering.get(kind);
    if (t && answer.ok && (answer.headers.get('content-type') ?? '').includes('json')) answer = holdedJson(answer.status, t(await answer.json()));
    if (fail?.after) {
      failing.delete(kind);
      return holdedError(fail.status, 'Something went wrong');
    }
    return answer;
  }

  function handle(kind, id, body) {
    if (kind === 'contact-create') {
      if (!body.name) return holdedError(422, 'name is required');
      const cid = newId();
      contacts.set(cid, { id: cid, ...body });
      return holdedJson(201, { id: cid });
    }
    if (kind === 'contact-update') {
      if (!contacts.has(id)) return holdedError(404, 'Contact not found');
      contacts.set(id, { ...contacts.get(id), ...body, id });
      return holdedJson(200, { id });
    }
    if (kind === 'invoice-create' || kind === 'creditnote-create') {
      if (!contacts.has(body.contact_id)) return holdedError(422, 'contact_id not found');
      if (!Array.isArray(body.items) || !body.items.length) return holdedError(422, 'items are required');
      const did = newId();
      const p = priced(body.items);
      docs.set(did, {
        id: did, type: kind.split('-')[0], number: null, draft: true, approvedAt: null, contactId: body.contact_id, series: body.number_line_id ?? null,
        description: body.description ?? null, notes: body.notes ?? null, body: body.body ?? null, date: body.date ?? null, currency: body.currency ?? null,
        language: body.language ?? null, ...p, payments: [], raw: body,
      });
      return holdedJson(201, { id: did });
    }
    const d = id ? docs.get(id) : null;
    const type = kind.split('-')[0];
    if (!d || d.type !== type) return holdedError(404, 'Document not found');
    if (kind.endsWith('-get')) return holdedJson(200, view(d));
    if (kind.endsWith('-approve')) {
      if (!d.draft) return holdedError(400, 'Document already approved');
      d.draft = false;
      d.approvedAt = Math.floor(Date.now() / 1000);
      d.number = `${type === 'invoice' ? 'F' : 'R'}26${String(++seq).padStart(4, '0')}`;
      return new Response('Invoice approved', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (kind.endsWith('-pay')) {
      const amountMinor = body.amount === undefined ? d.total : toCents(body.amount);
      d.payments.push({ amountMinor, currency: body.currency ?? null, treasuryId: body.treasury_id ?? null, date: body.date ?? null });
      return holdedJson(201, { id: newId() });
    }
    if (kind.endsWith('-pdf')) {
      if (d.draft) return holdedError(404, 'Document not found');
      return new Response(new TextEncoder().encode(`%PDF-1.4\n% fake ${d.type} ${d.number}\n%%EOF\n`), { status: 200, headers: { 'content-type': 'application/pdf' } });
    }
    return holdedError(404, 'Not found');
  }

  return {
    fetch,
    contacts,
    docs,
    requests,
    /** The next call of `kind` answers `status` (500); with `after` it does its work first (the answer is lost). */
    failNext(kind, { status = 500, after = false } = {}) {
      failing.set(kind, { status, after });
    },
    /** Every later JSON answer of `kind` goes through `fn` (null stops it). */
    tamper(kind, fn) {
      if (fn) tampering.set(kind, fn);
      else tampering.delete(kind);
    },
    /** Documents of one type ('invoice' | 'creditnote'). */
    list(type = 'invoice') {
      return [...docs.values()].filter((d) => d.type === type);
    },
    reset() {
      contacts.clear();
      docs.clear();
      requests.length = 0;
      failing.clear();
      tampering.clear();
      ids = 0;
      seq = 0;
    },
  };
}

/** The Holded API under /holded on the stub server. */
async function holdedApi(fake, req, res, path) {
  let body = '';
  for await (const chunk of req) body += chunk;
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
  const answer = await fake.fetch(new Request(`http://stub${path}`, { method: req.method, headers, body: req.method === 'GET' || req.method === 'HEAD' ? undefined : body }));
  res.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json' });
  res.end(Buffer.from(await answer.arrayBuffer()));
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
  // Test control (Task 9): a refund Stripe accepted and then could not make (its status, before a `refund.updated` webhook says so).
  const refundStatus = /^\/__refund-status\/([^/]+)\/(failed|succeeded)$/.exec(path);
  if (req.method === 'POST' && refundStatus) {
    const r = fake.refunds.get(refundStatus[1]);
    if (!r) return send(res, 404, { error: 'not_found' });
    r.status = refundStatus[2];
    return send(res, 200, { id: r.id, status: r.status });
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
  const holded = createHoldedFake();
  const github = { status: 204, calls: [] };
  const server = http.createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://stub').pathname;
    if (req.method === 'POST' && path === '/vies/check-vat-number') return void vies(req, res);
    if (fake && path.startsWith('/stripe/')) return void stripePages(fake, req, res, path.slice('/stripe'.length));
    if (path === '/github/__calls') {
      if (req.method === 'GET') return send(res, 200, { calls: github.calls });
      return void readJson(req).then((body) => {
        github.status = Number(body?.status) || 204;
        github.calls.length = 0;
        send(res, 200, { ok: true });
      });
    }
    if (req.method === 'POST' && /^\/github\/repos\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/dispatches$/.test(path)) {
      return void readJson(req).then((body) => {
        github.calls.push({ path: path.slice('/github'.length), authorization: req.headers.authorization ?? '', body });
        res.writeHead(github.status).end();
      });
    }
    if (path.startsWith('/holded/')) return void holdedApi(holded, req, res, path.slice('/holded'.length));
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
        holded,
        github,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const s = await startStubs({ port: Number(process.env.STUB_PORT) || 8789 });
  console.log(`stubs listening on ${s.url}`);
}
