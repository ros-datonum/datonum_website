// Plan 4, Task 12: the lead email from the back office. GET /api/admin/leads/:userId/email (the draft) and POST (the send).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dollarRows } from '../../src/lib/dollars';
import { estimateCosts } from '../../src/lib/scanner/estimate';
import { DEFAULT_SETTINGS } from '../../src/lib/settings';
import { MailError, testMailer } from '../../worker/lib/mailer';
import { optOut, setConsent } from '../../worker/lib/marketing';
import { subscribe, type LiveEvent } from '../../worker/lib/bus';
import { call as raw, env } from './env';
import { call } from './helpers';
import { admin, putSettings, resetSettings, useFakes, withOrder } from './orderSetup';

type Body = Record<string, any>;
useFakes();
beforeEach(async () => {
  testMailer.reset();
  await resetSettings();
});

const draftOf = async (userId: string) => {
  const a = await admin();
  return call('GET', `/api/admin/leads/${userId}/email`, undefined, a.cookie);
};
const post = async (userId: string, body: Body) => {
  const a = await admin();
  return call('POST', `/api/admin/leads/${userId}/email`, body, a.cookie);
};
/** An account with one saved workflow (demo-1, size M), consented to marketing. */
async function lead(country = 'US', name: string | null = 'Ana Maria Lopez', runs: number | null = 100_000) {
  const o = await withOrder(country, 1);
  await setConsent(env.DB, o.userId, 'test', Date.now());
  await env.DB.prepare('update users set name = ? where id = ?').bind(name, o.userId).run();
  if (runs !== null) await env.DB.prepare('update workflows set runs_per_month = ? where user_id = ?').bind(runs, o.userId).run();
  return o;
}

describe('GET draft', () => {
  it('404 for a non-admin; 404 for an unknown account', async () => {
    const o = await lead();
    expect((await call('GET', `/api/admin/leads/${o.userId}/email`, undefined, o.cookie)).status).toBe(404);
    expect((await draftOf('nobody')).status).toBe(404);
  });

  it('fills every variable from the account, the saving being the report\'s estimate', async () => {
    const o = await lead();
    const wf = await (await call('GET', `/api/workflows/${(await env.DB.prepare('select id from workflows where user_id = ?').bind(o.userId).first<{ id: string }>())!.id}`, undefined, o.cookie)).json() as Body;
    const dr = dollarRows({ file: 'x', name: 'x', key: '', wf: wf.workflow, result: wf.result }, estimateCosts(wf.workflow, wf.result, { runsPerMonth: 100_000 }));
    expect(dr.saved).toBeGreaterThan(0);
    const saving = `$${Math.round(dr.saved).toLocaleString('en-US')}`;
    const d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.to).toBe(o.email);
    expect(d.subject).toBe(`Your flow-0.json scan: ${wf.hotspots} ${wf.hotspots === 1 ? "place" : "places"} to cut the AI bill`);
    expect(d.text).toContain('Hi Ana,');
    expect(d.text).toContain(`about ${saving} a month`);
    expect(d.text).toContain('size M, $690 ex. VAT');
    expect(d.text).not.toMatch(/\{\w+\}/);
  });

  it('no name: no greeting line, the email starts with the next paragraph; no runs: no estimate, the variable is empty', async () => {
    const o = await lead('US', null, null);
    const d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.text.startsWith('You scanned flow-0.json on datonum.com.')).toBe(true);
    expect(d.text).not.toMatch(/^Hi\b/m);
    expect(d.text).not.toContain('By our estimate');
    expect(d.text).not.toContain('a month');
    expect(d.text).toContain('We fix this kind of workflow for a fixed price: size M');
    expect(d.text).not.toMatch(/\{\w+\}|  /);
    expect(d.missing).toEqual(['savingPerMonth']);
  });

  it('the price is in the billing currency, and so is the saving: the USD estimate at the rate the M prices imply (batch 4, item 3)', async () => {
    const o = await lead('DE');
    const wf = await (await call('GET', `/api/workflows/${(await env.DB.prepare('select id from workflows where user_id = ?').bind(o.userId).first<{ id: string }>())!.id}`, undefined, o.cookie)).json() as Body;
    const dr = dollarRows({ file: 'x', name: 'x', key: '', wf: wf.workflow, result: wf.result }, estimateCosts(wf.workflow, wf.result, { runsPerMonth: 100_000 }));
    const eur = Math.round((dr.saved * DEFAULT_SETTINGS.prices.M.EUR!) / DEFAULT_SETTINGS.prices.M.USD);
    const d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.text).toContain(`size M, €${DEFAULT_SETTINGS.prices.M.EUR} ex. VAT`);
    expect(d.text).toContain(`about €${eur.toLocaleString('en-US')} a month`);
    expect(d.text).not.toContain('$');
  });

  it('a GBP client reads both in pounds; a currency with no M price falls back to USD for both', async () => {
    const gb = await lead('GB');
    let d = (await (await draftOf(gb.userId)).json()) as Body;
    expect(d.text).toMatch(/about £[\d,]+ a month/);
    expect(d.text).toContain(`size M, £${DEFAULT_SETTINGS.prices.M.GBP} ex. VAT`);
    expect(d.text).not.toContain('$');
    await putSettings((s) => {
      s.prices.M.GBP = null;
    });
    d = (await (await draftOf(gb.userId)).json()) as Body;
    expect(d.text).toMatch(/about \$[\d,]+ a month/);
    expect(d.text).toContain(`size M, $${DEFAULT_SETTINGS.prices.M.USD} ex. VAT`);
    expect(d.text).not.toMatch(/£|US\$/);
  });

  it('review M1: a subject with {firstName} and no name keeps its text; a longer first line keeps its sentence', async () => {
    await putSettings((st) => {
      st.marketing.subject = 'Your scan, {firstName}';
      st.marketing.text = 'Hi {firstName}, thanks for scanning {workflow}.\n\nRos';
    });
    const o = await lead('US', null);
    const d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.subject).toBe('Your scan');
    expect(d.text).toBe('Hi, thanks for scanning flow-0.json.\n\nRos');
  });

  it('a custom size has no fixed price: that sentence is left out and the draft says so', async () => {
    const o = await lead();
    await env.DB.prepare("update workflows set size = 'custom' where user_id = ?").bind(o.userId).run();
    const d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.text).not.toContain('fixed price');
    expect(d.text).not.toContain('ex. VAT');
    expect(d.text).toContain('You send a few past inputs');
    expect(d.missing).toEqual(['size', 'price']);
  });

  it('1 hotspot reads "1 place"; 0 hotspots leaves that sentence out (and the subject falls back)', async () => {
    const o = await lead();
    await env.DB.prepare('update workflows set hotspots = 1 where user_id = ?').bind(o.userId).run();
    let d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.subject).toBe('Your flow-0.json scan: 1 place to cut the AI bill');
    expect(d.text).toContain('The scan found 1 place where it spends');
    await env.DB.prepare('update workflows set hotspots = 0 where user_id = ?').bind(o.userId).run();
    d = (await (await draftOf(o.userId)).json()) as Body;
    expect(d.text).not.toContain('The scan found');
    expect(d.text).toContain('You scanned flow-0.json on datonum.com.');
    expect(d.missing).toContain('hotspots');
    expect(d.subject).toBe('Your Datonum scan');
  });

  it('403 not_eligible for an account that has not consented; an opted-out one too', async () => {
    const o = await withOrder('US', 1);
    expect((await draftOf(o.userId)).status).toBe(403);
    await setConsent(env.DB, o.userId, 'test', Date.now());
    expect((await draftOf(o.userId)).status).toBe(200);
    await optOut(env.DB, o.userId, Date.now() + 10);
    expect((await draftOf(o.userId)).status).toBe(403);
  });

  it('editing the template in settings changes the next draft', async () => {
    const o = await lead();
    await putSettings((s) => { s.marketing.subject = 'New: {workflow}'; });
    expect(((await (await draftOf(o.userId)).json()) as Body).subject).toBe('New: flow-0.json');
  });
});

describe('POST send', () => {
  it('sends with the sender, reply-to, footer, headers; records the time; tells the admin pages', async () => {
    const o = await lead();
    await putSettings((s) => { s.marketing.senderName = 'Ros at Datonum'; s.marketing.senderEmail = 'ros@datonum.com'; });
    const events: LiveEvent[] = [];
    const off = subscribe({ userId: 'adm', sessionHash: 'h', isAdmin: true }, (e) => events.push(e));
    const res = await post(o.userId, { subject: 'Hello', text: 'Line one\n\nLine two' });
    off();
    expect(res.status).toBe(200);
    const m = testMailer.sent.find((x) => x.to === o.email)!;
    expect(m.from).toBe('Ros at Datonum <ros@datonum.com>');
    expect(m.replyTo).toBe('hello@datonum.com');
    expect(m.subject).toBe('Hello');
    expect(m.text).toContain("You're getting this because you said yes to tips and offers from Datonum, or you're a client of ours. Unsubscribe: https://datonum.com/unsubscribe?u=");
    expect(m.html).toContain('>Unsubscribe</a>');
    const post1 = /<(https:\/\/datonum\.com\/api\/marketing\/unsubscribe\?[^>]+)>/.exec(m.headers!['List-Unsubscribe']!)!;
    expect(m.headers!['List-Unsubscribe']).toContain('<mailto:ros@datonum.com?subject=unsubscribe>');
    expect(m.headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
    const last = await env.DB.prepare('select marketing_last_sent_at as t from users where id = ?').bind(o.userId).first<{ t: number }>();
    expect(Date.now() - last!.t).toBeLessThan(10_000);
    expect(events).toContainEqual({ type: 'admin', change: 'client', userId: o.userId });
    // The header URL works: a POST opts the account out, and then a send is refused.
    const un = await raw(post1[1]!, { method: 'POST', headers: { 'CF-Connecting-IP': '192.0.2.10', 'content-type': 'application/x-www-form-urlencoded' }, body: 'List-Unsubscribe=One-Click' });
    expect(un.status).toBe(200);
    expect((await post(o.userId, { subject: 'Again', text: 'x', confirmRepeat: true })).status).toBe(403);
  });

  it('403 and no mail for an opted-out lead or one who never consented', async () => {
    const o = await lead();
    await optOut(env.DB, o.userId, Date.now() + 10);
    expect((await post(o.userId, { subject: 's', text: 't' })).status).toBe(403);
    expect(testMailer.sent.filter((x) => x.to === o.email)).toHaveLength(0);
  });

  it('a second send within 24 h is 409 with lastSentAt, then goes with confirmRepeat', async () => {
    const o = await lead();
    expect((await post(o.userId, { subject: 's', text: 't' })).status).toBe(200);
    const second = await post(o.userId, { subject: 's', text: 't' });
    expect(second.status).toBe(409);
    const b = (await second.json()) as Body;
    expect(b.error).toBe('sent_recently');
    expect(typeof b.lastSentAt).toBe('number');
    expect(testMailer.sent.filter((x) => x.to === o.email)).toHaveLength(1);
    expect((await post(o.userId, { subject: 's', text: 't', confirmRepeat: true })).status).toBe(200);
    expect(testMailer.sent.filter((x) => x.to === o.email)).toHaveLength(2);
  });

  it('a send after 24 h needs no confirmation', async () => {
    const o = await lead();
    await env.DB.prepare('update users set marketing_last_sent_at = ? where id = ?').bind(Date.now() - 25 * 3_600_000, o.userId).run();
    expect((await post(o.userId, { subject: 's', text: 't' })).status).toBe(200);
  });

  it('a Mailer error is 502 send_failed and records nothing', async () => {
    const o = await lead();
    const spy = vi.spyOn(testMailer, 'send').mockRejectedValueOnce(new MailError('down', 500));
    const res = await post(o.userId, { subject: 's', text: 't' });
    spy.mockRestore();
    expect(res.status).toBe(502);
    expect(((await res.json()) as Body).error).toBe('send_failed');
    const last = await env.DB.prepare('select marketing_last_sent_at as t from users where id = ?').bind(o.userId).first<{ t: number | null }>();
    expect(last!.t).toBeNull();
  });

  it('400 for a bad body', async () => {
    const o = await lead();
    for (const b of [{}, { subject: '', text: 't' }, { subject: 'a\nb', text: 't' }, { subject: 's', text: '  ' }, { subject: 's', text: 't', confirmRepeat: 'yes' }]) {
      expect((await post(o.userId, b)).status).toBe(400);
    }
  });
});
