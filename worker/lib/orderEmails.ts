// Client emails of the delivery flow (plan 3, Tasks 9, 10 and 13), registered with the `email` job: email 4 (`inputs-reminder`), email 5
// (`order-delivered`), plan 3b's order received for a private person (`order-received`), email 6 (`order-live`), email 7 (`order-result`), email 9 (`custom-quote`, payload `{ quoteId }`)
// and plan 3b's go-live reminder and never-live close (`go-live-reminder`, `never-live-closed`). Payloads carry the order id only; each template reads what it needs when
// the job runs. An order whose account is gone sends nothing.
import { registerEmailTemplate } from './emailJob';
import { customQuoteEmail, deliveredEmail, goLiveReminderEmail, inputsReminderEmail, liveEmail, neverLiveClosedEmail, orderReceivedEmail, resultEmail } from './emails';
import type { MailMessage } from './mailer';
import { lineDelivery, ORDER_COLUMNS, orderInputs, orderLines, type Order } from './orders';
import type { Env } from '../env';
import { quoteDelivery, quoteScope } from '../../src/lib/orderView';
import { formatMinor } from '../../src/lib/quoteView';
import { QUOTE_COLUMNS, quoteGross, type QuoteRow } from './quotes';
import { loadBilling } from './pricing';
import { dayText, deliveryRangeText, goLiveLastDay, inputsRange, resultFigures, withdrawalEndDate, type MeasurementInput } from '../../src/lib/orderView';
import { currentSettings } from './settings';
import { madridDate } from './workdays';


const workflowName = (name: string) => name.replace(/\.json$/i, '');
const orderUrl = (env: Env, id: string) => `${env.SITE_URL}/account/orders#order-${id}`;

async function load(env: Env, p: Record<string, unknown>) {
  const order = await env.DB.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(String(p.orderId ?? '')).first<Order>();
  if (!order?.userId) return null;
  const user = await env.DB.prepare('select email from users where id = ?').bind(order.userId).first<{ email: string }>();
  if (!user) return null;
  const lines = await orderLines(env.DB, order.id);
  return { order, email: user.email, lines, names: lines.map((l) => workflowName(l.name)) };
}

// Plan 3b (QB4): a private person's order received, queued by markPaid with the payment. It states the consent to start and the
// withdrawal period (WITHDRAWAL_DAYS from payment); email 3 follows with the invoice. Nothing for a business snapshot, an order
// cancelled or refunded before the job ran, or a removed order or account. Copied to the billing email when it differs (QA26).
registerEmailTemplate('order-received', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.billingSnapshot.kind !== 'private' || o.order.paidAt === null) return [];
  if (o.order.status === 'cancelled' || o.order.status === 'refunded') return [];
  const mail = orderReceivedEmail({ number: o.order.number, until: dayText(withdrawalEndDate(o.order.paidAt), true) });
  const billing = o.order.billingSnapshot.billingEmail?.trim();
  const cc = billing && billing.toLowerCase() !== o.email.toLowerCase() ? [billing] : undefined;
  return [{ to: o.email, ...(cc ? { cc } : {}), subject: mail.subject, html: mail.html, text: mail.text, tags: ['order-received'] }];
});

// Email 4: sent by the timer (Task 12) and by the admin's "send again". Nothing once the inputs are in or the order moved on.
registerEmailTemplate('inputs-reminder', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.status !== 'data_requested' || o.order.inputsReceivedAt !== null) return [];
  // Delivery days and the inputs range as the order was sold (T2-r2): the due date is set from the same days when the inputs
  // arrive. A row from before the freeze reads the live settings.
  const settings = await currentSettings(env);
  const ranges = o.lines.map((l) => lineDelivery(l, settings)).filter((d): d is { min: number; max: number } => d !== null);
  let days: string | null = ranges.length ? deliveryRangeText(ranges) : null;
  if (days === null && o.order.quoteId) {
    const q = await env.DB.prepare('select delivery_days as d from quotes where id = ?').bind(o.order.quoteId).first<{ d: number | null }>();
    days = q?.d ? String(q.d) : null;
  }
  const mail = inputsReminderEmail({ number: o.order.number, names: o.names, days, inputs: inputsRange({ inputs: orderInputs(o.order, settings) }), inputsUrl: orderUrl(env, o.order.id) });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['inputs-reminder'] }];
});

// Email 5: the status was set to Delivered. N is the inputs tested; the admin cannot deliver unless all N matched (P40).
registerEmailTemplate('order-delivered', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.testedOn === null) return [];
  const mail = deliveredEmail({ names: o.names, tested: o.order.testedOn, orderUrl: orderUrl(env, o.order.id) });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['order-delivered'] }];
});

/** The order's measurement as savingView takes it, or null before one is entered. */
export async function loadMeasurement(env: Pick<Env, 'DB'>, orderId: string): Promise<MeasurementInput | null> {
  const m = await env.DB.prepare('select week_before_minor as "weekBeforeMinor", runs_before as "runsBefore", weeks from measurements where order_id = ?').bind(orderId)
    .first<{ weekBeforeMinor: number | null; runsBefore: number | null; weeks: MeasurementInput['weeks'] | string }>();
  if (!m) return null;
  const weeks = typeof m.weeks === 'string' ? (JSON.parse(m.weeks) as MeasurementInput['weeks']) : m.weeks;
  return { weekBeforeMinor: m.weekBeforeMinor ?? 0, runsBefore: m.runsBefore ?? 0, weeks };
}

// Email 7: the status was set to Done after a measurement. No measurement (done 14+ days after delivery, never live): no email.
registerEmailTemplate('order-result', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o) return [];
  const m = await loadMeasurement(env, o.order.id);
  if (!m || !m.weeks.length) return [];
  // The same three figures as the Done panel on the orders page (resultFigures).
  const f = resultFigures(m, o.order.netMinor, o.order.currency);
  const mail = resultEmail({
    names: o.names, weeks: f.weeks, weekBefore: f.weekBefore, weekAfter: f.weekAfter, savedPerWeek: f.savedPerWeek ?? '', price: f.price, paybackWeeks: f.paybackWeeks, saving: f.saving,
    orderUrl: orderUrl(env, o.order.id),
  });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['order-result'] }];
});

// Email 6: "It’s live" moved the order to measuring. The date is seven days on (measure_until) as a Madrid calendar day.
registerEmailTemplate('order-live', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.measureUntil === null) return [];
  const mail = liveEmail({ names: o.names, date: dayText(madridDate(o.order.measureUntil)), n8n: o.order.usesN8n, orderUrl: orderUrl(env, o.order.id) });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['order-live'] }];
});

// Email 9: a custom quote, queued with the quote (dedupe `email:quote:{id}`). Copied to the billing email when there is one and it
// differs from the account address. A quote whose account is gone sends nothing.
registerEmailTemplate('custom-quote', async (env, p): Promise<MailMessage[]> => {
  const q = await env.DB.prepare(`select ${QUOTE_COLUMNS} from quotes where id = ?`).bind(String(p.quoteId ?? '')).first<QuoteRow>();
  if (!q?.userId) return [];
  const user = await env.DB.prepare('select email from users where id = ?').bind(q.userId).first<{ email: string }>();
  if (!user) return [];
  const billing = await loadBilling(env.DB, q.userId);
  const e = billing?.billingEmail?.trim();
  const cc = e && e.toLowerCase() !== user.email.toLowerCase() ? [e] : [];
  // QB16: an individual sees the price with VAT too (the rate of the billing row's treatment now; none at 0%).
  const gross = billing?.kind === 'private' ? quoteGross(billing, q.amountMinor) : null;
  const mail = customQuoteEmail({
    workflows: q.workflows, scope: quoteScope(q), amount: formatMinor(q.amountMinor, q.currency), delivery: q.deliveryDays ? quoteDelivery(q.deliveryDays) : null,
    validUntil: dayText(q.validUntil, true), quoteUrl: `${env.SITE_URL}/account/orders#quote-${q.id}`,
    privateGross: gross && gross.vatPct > 0 ? { amount: formatMinor(gross.grossMinor, q.currency), ratePct: gross.vatPct } : null,
  });
  return [{ to: user.email, ...(cc.length ? { cc } : {}), subject: mail.subject, html: mail.html, text: mail.text, tags: ['custom-quote'] }];
});

// Plan 3b, Task 8: the go-live reminder, queued by its timer at delivered_at + 11 days. Nothing once the order went live or moved
// on. `closeOn` is the last day to click "It’s live" (goLiveLastDay); the guarantee sentences only for an order with a guaranteed line.
registerEmailTemplate('go-live-reminder', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.status !== 'delivered' || o.order.liveAt !== null || o.order.deliveredAt === null) return [];
  const mail = goLiveReminderEmail({
    names: o.names, delivered: dayText(madridDate(o.order.deliveredAt)), closeOn: dayText(goLiveLastDay(o.order.deliveredAt)),
    // The order's own guarantee period (plan 4).
    guarantee: o.lines.some((l) => l.guaranteeOffered), guaranteeDays: o.order.guaranteeDays, orderUrl: orderUrl(env, o.order.id),
  });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['go-live-reminder'] }];
});

// Plan 3b, Task 8: the never-live close, queued by closeNeverLive (the timer or the admin's fallback). Nothing unless the order is
// still done without going live (a refund since leaves it refunded: the refund email speaks for it).
registerEmailTemplate('never-live-closed', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.status !== 'done' || o.order.liveAt !== null || o.order.deliveredAt === null) return [];
  const mail = neverLiveClosedEmail({
    number: Number(o.order.number), names: o.names, delivered: dayText(madridDate(o.order.deliveredAt)),
    guarantee: o.lines.some((l) => l.guaranteeOffered), guaranteeDays: o.order.guaranteeDays, orderUrl: orderUrl(env, o.order.id),
  });
  return [{ to: o.email, subject: mail.subject, html: mail.html, text: mail.text, tags: ['never-live-closed'] }];
});
