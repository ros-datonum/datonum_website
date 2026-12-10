import { afterEach, describe, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import { fullReportEmail, signInCodeEmail } from '../../worker/lib/emails';
import { BrevoMailer, MailError, MemoryMailer, mailerFor } from '../../worker/lib/mailer';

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
      to: [{ email: 'a@b.co' }],
      subject: 'S',
      htmlContent: '<p>h</p>',
      textContent: 't',
      tags: ['sign-in'],
      attachment: [{ name: 'i.pdf', content: 'QUJD' }],
    });
  });

  it('throws MailError on non-2xx without leaking the key', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"message":"bad"}', { status: 401 })));
    const err = await new BrevoMailer('secret-key', 'hello@datonum.com').send(msg).catch((x) => x);
    expect(err).toBeInstanceOf(MailError);
    expect(err.status).toBe(401);
    expect(String(err.message)).not.toContain('secret-key');
  });

  it('throws MailError when the network fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('down'); }));
    await expect(new BrevoMailer('k', 'hello@datonum.com').send(msg)).rejects.toBeInstanceOf(MailError);
  });
});

describe('mailerFor', () => {
  it('returns a MemoryMailer for the test key and records messages', async () => {
    const m = mailerFor({ ...env, BREVO_API_KEY: 'test' } as never);
    expect(m).toBeInstanceOf(MemoryMailer);
    const r = await m.send({ to: 'a@b.co', subject: 'S', html: 'h', text: 't', tags: [] });
    expect(r.id).toBeTruthy();
    expect((m as MemoryMailer).sent).toHaveLength(1);
  });
  it('returns a BrevoMailer otherwise', () => {
    expect(mailerFor({ BREVO_API_KEY: 'k', MAIL_FROM: 'Datonum <hello@datonum.com>' } as never)).toBeInstanceOf(BrevoMailer);
  });
});
