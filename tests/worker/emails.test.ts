import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from './env';
import { fullReportEmail, fullReportsEmail, orderConfirmedEmail, inputsReminderEmail, orderReceivedEmail, refundAttentionEmail, refundUnmatchedEmail, signInCodeEmail } from '../../worker/lib/emails';
import { ActivityMailer, BrevoMailer, MailError, MemoryMailer, mailerFor } from '../../worker/lib/mailer';

const FOOTER = 'You got this because you scanned a workflow on datonum.com and asked for the report.';
const reportUrl = 'https://datonum.com/account/report?id=abc&x=1';
const base = { fileName: 'support-inbox.json', hotspots: 4, size: 'M' as const, price: '$690', reportUrl };

describe('signInCodeEmail', () => {
  const e = signInCodeEmail('482913');
  it('formats subject, preheader and copy', () => {
    expect(e.subject).toBe('Your Datonum sign-in code: 482 913');
    expect(e.preheader).toBe('It works for 10 minutes.');
    for (const body of [e.text, e.html]) {
      expect(body).toContain('482 913');
      expect(body).toContain('It works for 10 minutes and only once.');
      expect(body).toContain('You didn’t ask for a code? Ignore this email. Nobody can sign in without it.');
    }
  });
});

describe('fullReportEmail, custom size', () => {
  const e = fullReportEmail({ ...base, size: 'custom', price: '', customUrl: 'https://datonum.com/custom' });
  it('keeps the subject and the Open the report button, swaps the price line', () => {
    expect(e.subject).toBe('Full report: 4 cost hotspots in support-inbox');
    expect(e.preheader).toBe('Bigger than our L size. We quote the fix.');
    expect(e.html).toContain('Open the report');
    for (const body of [e.text, e.html]) {
      expect(body).toContain('this workflow is bigger than our L size, so we price the fix from your scan.');
      expect(body).toContain('We reply with a fixed quote within 1 working day.');
      expect(body).toContain('https://datonum.com/custom');
      expect(body).not.toContain('the fix for this size is');
    }
  });
});

describe('fullReportEmail', () => {
  it('formats subject and preheader', () => {
    const e = fullReportEmail(base);
    expect(e.subject).toBe('Full report: 4 cost hotspots in support-inbox');
    expect(e.preheader).toBe('Size M. The fix is $690.');
  });
  it('links the report and carries the footer', () => {
    const e = fullReportEmail(base);
    expect(e.html).toContain('Open the report');
    expect(e.html).toContain('href="https://datonum.com/account/report?id=abc&amp;x=1"');
    expect(e.text).toContain(reportUrl);
    expect(e.html).toContain(FOOTER);
    expect(e.text).toContain(FOOTER);
    expect(e.text).toContain('the fix for this size is $690, tested on your past inputs.');
  });
  it('uses the singular for one hotspot', () => {
    expect(fullReportEmail({ ...base, hotspots: 1 }).subject).toBe('Full report: 1 cost hotspot in support-inbox');
  });
  it('escapes the file name in HTML', () => {
    const e = fullReportEmail({ ...base, fileName: '<script>x</script>.json' });
    expect(e.html).not.toContain('<script>');
    expect(e.html).toContain('&lt;script&gt;');
  });
});

describe('fullReportEmail, custom size, plain text', () => {
  it('puts the request URL on its own line, never followed by a period', () => {
    const e = fullReportEmail({ ...base, size: 'custom', price: '', customUrl: 'https://datonum.com/custom' });
    expect(e.text).toMatch(/^https:\/\/datonum\.com\/custom$/m);
    expect(e.text).not.toMatch(/\/custom\./);
    expect(e.text).toContain('We reply with a fixed quote within 1 working day.');
  });
});

describe('fullReportsEmail (several workflows in one save)', () => {
  const account = 'https://datonum.com/account';
  const two = {
    reports: [
      { fileName: 'a.json', hotspots: 3, size: 'M' as const },
      { fileName: 'b.json', hotspots: 2, size: 'S' as const },
    ],
    accountUrl: account,
    customUrl: 'https://datonum.com/custom',
  };
  it('counts hotspots and workflows in the subject and preheader', () => {
    const e = fullReportsEmail(two);
    expect(e.subject).toBe('Full report: 5 cost hotspots in 2 workflows');
    expect(e.preheader).toBe('2 workflows, 5 cost hotspots.');
  });
  it('has one Open the report button to the account page, the intro and the footer', () => {
    const e = fullReportsEmail(two);
    expect(e.html.match(/Open the report/g)).toHaveLength(1);
    expect(e.html).toContain(`href="${account}"`);
    expect(e.text).toContain(`Open the report: ${account}`);
    for (const body of [e.text, e.html]) {
      expect(body).toContain('Here is the full report for the 2 workflows you scanned. For each hotspot it shows the node, why it adds to your bill and what to change.');
      expect(body).toContain('You can make the changes yourself from the report. If you’d rather we do it, the price of each fix is in the report. We test every fix on your past inputs.');
      expect(body).toContain(FOOTER);
      expect(body).not.toContain('Workflows bigger than our L size');
    }
  });
  it('adds the custom-size line when a workflow is custom, with the URL on its own line', () => {
    const e = fullReportsEmail({ ...two, reports: [two.reports[0]!, { fileName: 'big.json', hotspots: 3, size: 'custom' as const }] });
    expect(e.text).toContain('Workflows bigger than our L size get a quote instead.');
    expect(e.text).toMatch(/^https:\/\/datonum\.com\/custom$/m);
    expect(e.html).toContain('href="https://datonum.com/custom"');
    expect(e.text).toContain('the price of each fix is in the report');
  });
  it('when every workflow is custom there is no price line', () => {
    const e = fullReportsEmail({ ...two, reports: two.reports.map((r) => ({ ...r, size: 'custom' as const })) });
    expect(e.text).not.toContain('the price of each fix');
    expect(e.text).toContain('Workflows bigger than our L size get a quote instead.');
  });
});

describe('orderConfirmedEmail (email 3), plan 3b: a private order', () => {
  const base3 = {
    number: 1042, lines: [{ name: 'flow-0.json', size: 'M', kind: 'fix' as const, amount: '€639' }], inputsUrl: 'https://datonum.com/account/orders#order-o1',
    termsUrl: 'https://datonum.com/terms', invoiceNumber: 'F260001', guarantee: false, inputs: '10–20', guaranteeDays: 90,
  };
  const WITHDRAW = 'You asked us to start the work right away. You can withdraw from this order until 28 Dec 2026. Use “Withdraw from contract” on the order page, or email legal@datonum.com. Once we deliver the fixed workflow, you can’t withdraw anymore. If you withdraw before that, you pay for the work done up to that point.';

  it('private: the lines, "VAT 21%" and "Total, incl. VAT" add up; the withdrawal block after the inputs request, before the invoice line', () => {
    const e = orderConfirmedEmail({ ...base3, vat: { label: 'VAT 21%', amount: '€134.19' }, totalLabel: 'Total, incl. VAT', total: '€773.19', private: { until: '28 Dec 2026' } });
    expect(e.text).toBe(`Datonum

Thanks for the order. Here’s what you bought:

flow-0 · Size M  €639
VAT 21%  €134.19
Total, incl. VAT  €773.19

One thing we need from you: 10–20 past inputs for each workflow, so we can test the fixed copies. Pick them from n8n or upload files in your account.

Send past inputs: https://datonum.com/account/orders#order-o1

${WITHDRAW}

Your invoice F260001 is attached.
`);
    expect(e.html).toContain('>VAT 21%<');
    expect(e.html).toContain('>€134.19<');
    expect(e.html.indexOf('>VAT 21%<')).toBeLessThan(e.html.indexOf('>Total, incl. VAT<'));
    expect(e.html).toContain('>Total, incl. VAT<');
    expect(e.html).toContain('>€773.19<');
    expect(e.html).toContain('You can withdraw from this order until 28 Dec 2026.');
    expect(e.html).toContain('<a href="mailto:legal@datonum.com"');
    expect(e.html.indexOf('Send past inputs')).toBeLessThan(e.html.indexOf('You asked us to start'));
    expect(e.html.indexOf('You asked us to start')).toBeLessThan(e.html.indexOf('Your invoice F260001'));
    expect(e.html).not.toContain('ex. VAT');
  });

  it('the inputs range and the guarantee period come from the values the job passes (plan 4, Task 2)', () => {
    const e = orderConfirmedEmail({ ...base3, vat: null, totalLabel: 'Total, ex. VAT', total: '€639', private: null, inputs: '5–15', guarantee: true, guaranteeDays: 60 });
    for (const body of [e.text, e.html]) {
      expect(body).toContain('5–15 past inputs for each workflow');
      expect(body).toContain('60-day payback guarantee');
      expect(body).not.toMatch(/10–20|90-day/);
    }
    expect(e.preheader).toBe('Next: send 5–15 past inputs for each workflow.');
    const r = inputsReminderEmail({ number: 1042, names: ['a'], days: '7', inputs: '5–15', inputsUrl: 'https://datonum.com/x' });
    expect(r.text).toContain('until we have 5–15 past inputs.');
    expect(r.text).toContain('Delivery takes 7 working days');
  });

  it('business: "Total, ex. VAT", no withdrawal block', () => {
    const e = orderConfirmedEmail({ ...base3, vat: null, totalLabel: 'Total, ex. VAT', total: '€639', private: null });
    for (const body of [e.text, e.html]) {
      expect(body).toContain('Total, ex. VAT');
      expect(body).not.toContain('incl. VAT');
      expect(body).not.toContain('withdraw');
      expect(body).not.toContain('VAT 21%');
    }
  });
});

describe('orderReceivedEmail (plan 3b, QB4: a private person, sent with the payment)', () => {
  it('copy: the subject, thanks, the withdrawal block with the date, the invoice to follow', () => {
    const e = orderReceivedEmail({ number: 1042, until: '28 Dec 2026' });
    expect(e.subject).toBe('We received your order #1042');
    expect(e.text).toBe(`Datonum

Thanks for your order.

You asked us to start the work right away. You can withdraw from this order until 28 Dec 2026. Use “Withdraw from contract” on the order page, or email legal@datonum.com. Once we deliver the fixed workflow, you can’t withdraw anymore. If you withdraw before that, you pay for the work done up to that point.

Your invoice follows in a separate email.
`);
    expect(e.html).toContain('<a href="mailto:legal@datonum.com"');
    expect(e.html).toContain('You can withdraw from this order until 28 Dec 2026.');
    expect(e.html).toContain('Your invoice follows in a separate email.');
  });
});

describe('BrevoMailer', () => {
  afterEach(() => vi.unstubAllGlobals());
  const msg = { to: 'a@b.co', subject: 'S', html: '<p>h</p>', text: 't', tags: ['sign-in'] };

  it('posts the Brevo payload with the api-key header', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messageId: '<m1>' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    const out = await new BrevoMailer('key-1', 'Datonum <hello@datonum.com>').send({
      ...msg,
      attachments: [{ name: 'i.pdf', contentBase64: 'QUJD' }],
    });
    expect(out).toEqual({ id: '<m1>' });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.brevo.com/v3/smtp/email');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['api-key']).toBe('key-1');
    expect(JSON.parse(init.body as string)).toEqual({
      sender: { name: 'Datonum', email: 'hello@datonum.com' },
      to: [{ email: 'a@b.co', contactPixelTrackingConsent: false }],
      subject: 'S',
      htmlContent: '<p>h</p>',
      textContent: 't',
      tags: ['sign-in'],
      attachment: [{ name: 'i.pdf', content: 'QUJD' }],
    });
  });

  it('sends cc as Brevo cc recipients (and none without it)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ messageId: '<m2>' }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    await new BrevoMailer('key-1', 'hello@datonum.com').send({ ...msg, cc: ['ap@acme.example'] });
    await new BrevoMailer('key-1', 'hello@datonum.com').send(msg);
    const bodies = (fetchMock.mock.calls as unknown as [string, RequestInit][]).map(([, init]) => JSON.parse(init.body as string));
    expect(bodies[0].cc).toEqual([{ email: 'ap@acme.example', contactPixelTrackingConsent: false }]);
    expect(bodies[0].to).toEqual([{ email: 'a@b.co', contactPixelTrackingConsent: false }]);
    expect('cc' in bodies[1]).toBe(false);
  });

  it('throws MailError on non-2xx without leaking the key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"bad"}', { status: 401 })));
    const err = await new BrevoMailer('secret-key', 'hello@datonum.com').send(msg).catch((x) => x);
    expect(err).toBeInstanceOf(MailError);
    expect(err.status).toBe(401);
    expect(String(err.message)).not.toContain('secret-key');
  });

  it('gives the request a 10 second timeout, and a timeout is a MailError', async () => {
    let signal: AbortSignal | undefined;
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      throw new DOMException('The operation timed out.', 'TimeoutError');
    }));
    const err = await new BrevoMailer('k', 'hello@datonum.com').send(msg).catch((x) => x);
    expect(err).toBeInstanceOf(MailError);
    expect(err.status).toBe(0);
    expect(signal).toBeInstanceOf(AbortSignal);
  });

  it('throws MailError when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    await expect(new BrevoMailer('k', 'hello@datonum.com').send(msg)).rejects.toBeInstanceOf(MailError);
  });
});

describe('mailerFor', () => {
  it('returns the MemoryMailer behind ActivityMailer for the test key, and records messages', async () => {
    const m = mailerFor({ ...env, BREVO_API_KEY: 'test' } as never);
    expect(m).toBeInstanceOf(ActivityMailer);
    const inner = (m as ActivityMailer).inner as MemoryMailer;
    expect(inner).toBeInstanceOf(MemoryMailer);
    inner.reset();
    const r = await m.send({ to: 'a@b.co', subject: 'S', html: 'h', text: 't', tags: [] });
    expect(r.id).toBeTruthy();
    expect(inner.sent).toHaveLength(1);
    expect(inner.sent[0]!.activity).toEqual({ 'a@b.co': false });
  });
  it('returns a BrevoMailer behind ActivityMailer otherwise', () => {
    const m = mailerFor({ ...env, BREVO_API_KEY: 'k', MAIL_FROM: 'Datonum <hello@datonum.com>' } as never);
    expect((m as ActivityMailer).inner).toBeInstanceOf(BrevoMailer);
  });
});

describe('refundAttentionEmail, stripe-failed (plan 3b, Task 9: C1)', () => {
  const base = { orderId: 'ord_1', refundId: 'ref_1', number: 1042, amount: '$690', reason: 'stripe-failed' as const };

  it('with a credit note already issued: never points to the order refund route, names the retry route', () => {
    const e = refundAttentionEmail({ ...base, creditNote: { number: 'R260007' } });
    for (const body of [e.text, e.html]) {
      expect(body).toContain('failed after it was accepted');
      expect(body).toContain(
        'A credit note R260007 was already issued for this refund. Don’t refund from POST /api/admin/orders/:id/refund: that issues a second credit note. Refund it again with POST /api/admin/refunds/ref_1/retry: a new Stripe refund that reuses this credit note and sends the client the refund email.',
      );
      expect(body).not.toContain('refund again from the admin API');
    }
  });

  it('a credit note whose number is not known yet (a draft): the same advice without a number', () => {
    const e = refundAttentionEmail({ ...base, creditNote: { number: null } });
    expect(e.text).toContain('A credit note was already issued for this refund. Don’t refund from POST /api/admin/orders/:id/refund');
    expect(e.text).toContain('POST /api/admin/refunds/ref_1/retry');
  });

  it('QB10: a credit note that may exist (its creation started, no id saved): check Holded first, then the retry route', () => {
    const e = refundAttentionEmail({ ...base, creditNoteMaybe: true });
    for (const body of [e.text, e.html]) {
      expect(body).toContain(
        'A credit note may already exist in Holded for this refund: its creation started but no id was saved. Check Holded first. Don’t refund from POST /api/admin/orders/:id/refund: that can issue a second credit note. Refund it again with POST /api/admin/refunds/ref_1/retry, which never posts a second credit note.',
      );
      expect(body).not.toContain('refund again from the admin API');
    }
    // A known credit note wins over the marker.
    expect(refundAttentionEmail({ ...base, creditNote: { number: 'R1' }, creditNoteMaybe: true }).text).toContain('A credit note R1 was already issued');
  });

  it('without a credit note: today’s advice', () => {
    for (const creditNote of [null, undefined]) {
      const e = refundAttentionEmail({ ...base, creditNote });
      expect(e.text).toContain('Check the refund in the Stripe dashboard (the card may be closed), then refund again from the admin API, or by another route, if it is still due. The order’s status was not changed.');
      expect(e.text).not.toContain('/retry');
    }
  });
});

describe('refundUnmatchedEmail (plan 3b, Task 9: C2)', () => {
  it('names the Stripe refund, the payment intent and the amount; internal copy', () => {
    const e = refundUnmatchedEmail({ stripeRefundId: 're_123', paymentIntent: 'pi_456', amount: '€300' });
    expect(e.subject).toBe('Failed refund matches no refund of ours: re_123');
    for (const body of [e.text, e.html]) {
      expect(body).toContain('re_123');
      expect(body).toContain('pi_456');
      expect(body).toContain('€300');
    }
    expect(refundUnmatchedEmail({ stripeRefundId: 're_9', paymentIntent: null, amount: '$1' }).text).toContain('Payment intent: unknown');
  });
});
