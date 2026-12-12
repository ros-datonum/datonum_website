// Client emails of the delivery flow (plan 3, Tasks 9 and 10), registered with the `email` job: email 4 (`inputs-reminder`), email 5
// (`order-delivered`), email 6 (`order-live`) and email 7 (`order-result`). Payloads carry the order id only; each template reads what it needs when
// the job runs. An order whose account is gone sends nothing.
import { registerEmailTemplate } from './emailJob';
import { deliveredEmail, inputsReminderEmail, liveEmail, resultEmail } from './emails';
import type { MailMessage } from './mailer';
import { ORDER_COLUMNS, orderLines, type Order } from './orders';
import type { Env } from '../env';
import { dayText, deliveryDaysText, resultFigures, type MeasurementInput } from '../../src/lib/orderView';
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

// Email 4: sent by the timer (Task 12) and by the admin's "send again". Nothing once the inputs are in or the order moved on.
registerEmailTemplate('inputs-reminder', async (env, p): Promise<MailMessage[]> => {
  const o = await load(env, p);
  if (!o || o.order.status !== 'data_requested' || o.order.inputsReceivedAt !== null) return [];
  const sizes = o.lines.map((l) => l.size).filter((s): s is 'S' | 'M' | 'L' => s !== 'custom');
  let days: string | null = sizes.length ? deliveryDaysText(sizes) : null;
  if (days === null && o.order.quoteId) {
    const q = await env.DB.prepare('select delivery_days as d from quotes where id = ?').bind(o.order.quoteId).first<{ d: number | null }>();
    days = q?.d ? String(q.d) : null;
  }
  const mail = inputsReminderEmail({ number: o.order.number, names: o.names, days, inputsUrl: orderUrl(env, o.order.id) });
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
