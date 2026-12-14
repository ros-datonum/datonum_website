// After payment (plan 3, Task 7): the `holded-invoice` job (queued by markPaid), email 3 with the invoice PDF, and the two
// admin notices of the payment flow. Registered on import (worker/index.ts imports this module).
//
// `holded-invoice` is idempotent (P8) on the marker path (PF3, Step 0: Holded has no searchable reference). Every step is
// safe to run again, and each result is committed in its own statement before the next Holded call:
//   0. Contact: reuse the Holded contact of the account's latest earlier order that names the same buyer (sameBuyer: the
//      kind, and the company and VAT number of a business or the full name of a private person), updated with this order's
//      billing snapshot; otherwise create one. Its id is saved at once. A lost answer here can only leave a spare contact,
//      never a second invoice.
//   1. Draft: `holded_invoice_id` set → skip. Otherwise, if `holded_invoice_started_at` is already set, an earlier run
//      may have created the invoice without saving its id: InvoiceNeedsAttention (the job fails at once, no retry) and one
//      invoice-needs-attention email to the admins per marker (a re-queued run that hits it again emails again). Never a
//      blind re-create. If not set: set it (only if still unset), then create the draft and save its id at once. Holded
//      refusing the request (4xx) created nothing, so the marker is cleared for the retry; a 5xx, a timeout or a lost answer
//      keeps it.
//   1b. Number: while the invoice is a draft its total is compared with the order's BEFORE approving (approving assigns the
//      legal number). A mismatch stops the job at once (InvoiceNeedsAttention) with the attention email; the draft stays
//      for a person, no payment is recorded and email 3 is not queued. Otherwise approve and save the number.
//   2. Payment: the numbered invoice's total is checked again (a backstop for an invoice approved by hand or before this
//      check: the same stop, no payment, no email 3), then the payment is recorded unless Holded shows it paid. Holded not
//      saying what is pending is an error (retried), never "paid".
//   3. One transaction: email 3 queued once per order (a job with its dedupe key, whatever its status, means it was queued
//      already); an order canceled or refunded by then gets the invoice with neutral copy (payload `closed`). After commit:
//      `{ type: 'order', change: 'invoice' }` to the owner.
import type { Env } from '../env';
import { publish } from './bus';
import { adminAddresses, registerEmailTemplate } from './emailJob';
import { closedOrderInvoiceEmail, invoiceAttentionEmail, orderConfirmedEmail, otherPaidSessionEmail, paidAfterDeletionEmail } from './emails';
import { HoldedError, holdedFor } from './holded';
import { enqueue, FailJobNow, registerJob } from './jobs';
import type { MailMessage } from './mailer';
import { ORDER_COLUMNS, orderInputs, orderLines, type BillingSnapshot, type Order } from './orders';
import type { Db } from '../platform/pg';
import { formatMinor } from '../../src/lib/quoteView';
import { dayText, inputsRange, withdrawalEndDate } from '../../src/lib/orderView';
import { currentSettings } from './settings';

/** The job stopped because a person must look at the order's invoice in Holded (P8/PF3). */
export class InvoiceNeedsAttention extends FailJobNow {
  override name = 'InvoiceNeedsAttention';
}

/** Email 3 was asked for before the order had its invoice (it is queued only after, so this is a retry-able oddity). */
export class InvoiceMissingError extends Error {
  override name = 'InvoiceMissingError';
}

/**
 * Two billing snapshots name the same buyer: the same kind (none is a business), and for a business the same company name and
 * VAT number (both absent counts as the same), for a private person the same full name. Only then may an order reuse an earlier
 * order's Holded contact: the update would otherwise rewrite the contact that earlier invoices and their credit notes point to.
 */
export function sameBuyer(a: Pick<BillingSnapshot, 'kind' | 'companyName' | 'fullName' | 'vatId'>, b: Pick<BillingSnapshot, 'kind' | 'companyName' | 'fullName' | 'vatId'>): boolean {
  const kindA = a.kind === 'private' ? 'private' : 'business';
  const kindB = b.kind === 'private' ? 'private' : 'business';
  if (kindA !== kindB) return false;
  if (kindA === 'private') return (a.fullName ?? null) === (b.fullName ?? null);
  return (a.companyName ?? null) === (b.companyName ?? null) && (a.vatId ?? null) === (b.vatId ?? null);
}

const loadOrder = (db: Db, id: string) => db.prepare(`select ${ORDER_COLUMNS} from orders where id = ?`).bind(id).first<Order>();

/**
 * Queues `payload` as an `email` job unless any job (queued, done, failed or cancelled) already carries `key`: once per
 * order, even when the step that queues it runs again after the job was sent.
 */
async function enqueueEmailOnce(db: Db, key: string, payload: Record<string, unknown>): Promise<boolean> {
  const seen = await db.prepare('select 1 as x from jobs where dedupe_key = ? limit 1').bind(key).first<{ x: number }>();
  if (seen) return false;
  return (await enqueue(db, 'email', payload, { dedupeKey: key })) !== null;
}

/**
 * One attention email per order, reason and occurrence: `unknown` once per marker (`holded_invoice_started_at`), so a run
 * re-queued by a person that hits the marker again emails again; `draft-total` and `total` once per Holded document and
 * attempt (the run's time: those stops never retry by themselves, so each hit is a run a person queued again, QA30).
 */
const attention = (env: Env, orderId: string, reason: 'unknown' | 'draft-total' | 'total', occurrence: string | number, totals?: { order: number; holded: number }) =>
  env.DB.tx((db) => enqueueEmailOnce(db, `email:invoice-attention:${orderId}:${reason}:${occurrence}`, { template: 'invoice-attention', orderId, reason, ...(totals ? { holdedTotalMinor: totals.holded } : {}) }));

/** The `holded-invoice` job (payload `{ orderId }`). */
export async function runHoldedInvoice(env: Env, payload: Record<string, unknown>): Promise<void> {
  const orderId = String(payload.orderId ?? '');
  let order = await loadOrder(env.DB, orderId);
  // Removed, or never paid: nothing to invoice.
  if (!order || order.paidAt === null || order.status === 'pending_payment') return;
  const holded = holdedFor(env);
  const reload = async () => (order = (await loadOrder(env.DB, orderId))!);

  // 0. Contact.
  if (!order.holdedContactId) {
    const earlier = order.userId
      ? (await env.DB.prepare(
          'select holded_contact_id as id, billing_snapshot as snapshot from orders where user_id = ? and id <> ? and holded_contact_id is not null order by paid_at desc nulls last, number desc',
        ).bind(order.userId, order.id).all<{ id: string; snapshot: BillingSnapshot }>()).results
      : [];
    const same = earlier.find((e) => sameBuyer(e.snapshot, order!.billingSnapshot));
    const contactId = await holded.upsertContact(order.billingSnapshot, same?.id ?? null);
    await env.DB.prepare('update orders set holded_contact_id = ? where id = ? and holded_contact_id is null').bind(contactId, order.id).run();
    await reload();
  }

  // 1. Invoice.
  if (!order.holdedInvoiceId) {
    const mark = order.holdedInvoiceStartedAt === null
      ? await env.DB.prepare('update orders set holded_invoice_started_at = ? where id = ? and holded_invoice_started_at is null and holded_invoice_id is null')
          .bind(Date.now(), order.id).run()
      : null;
    if (!mark || mark.meta.changes !== 1) {
      console.error(`holded invoice for order ${order.id} needs attention (started, no id)`);
      const startedAt = (await loadOrder(env.DB, order.id))?.holdedInvoiceStartedAt ?? 0;
      await attention(env, order.id, 'unknown', startedAt);
      throw new InvoiceNeedsAttention();
    }
    const lines = await orderLines(env.DB, order.id);
    const saveIds = (docId: string, number: string | null) =>
      env.DB.prepare('update orders set holded_invoice_id = ?, holded_invoice_number = coalesce(?, holded_invoice_number) where id = ? and holded_invoice_id is null')
        .bind(docId, number, order!.id).run();
    let made: { docId: string };
    try {
      made = await holded.createInvoice(order, lines, order.billingSnapshot, order.billingSnapshot.tax);
    } catch (err) {
      if (err instanceof HoldedError && err.status >= 400 && err.status < 500) {
        // Refused: Holded created nothing, so the next run may create it.
        await env.DB.prepare('update orders set holded_invoice_started_at = null where id = ? and holded_invoice_id is null').bind(order.id).run();
      }
      throw err;
    }
    await saveIds(made.docId, null);
    await reload();
  }
  const docId = order.holdedInvoiceId!;

  // 1b. Number: the draft's total first, then approve.
  if (!order.holdedInvoiceNumber) {
    const draft = await holded.getInvoice(docId);
    if (draft.draft && draft.totalMinor !== order.totalMinor) {
      console.error(`holded draft total differs from order ${order.id} (invoice ${docId}); not approved`);
      await attention(env, order.id, 'draft-total', `${docId}:${Date.now()}`, { order: order.totalMinor, holded: draft.totalMinor });
      throw new InvoiceNeedsAttention();
    }
    const done = await holded.finishInvoice(docId);
    await env.DB.prepare('update orders set holded_invoice_number = ? where id = ?').bind(done.number, order.id).run();
    await reload();
  }

  // 2. Payment.
  const inv = await holded.getInvoice(docId);
  if (inv.totalMinor !== order.totalMinor) {
    console.error(`holded invoice total differs from order ${order.id} (invoice ${docId})`);
    await attention(env, order.id, 'total', `${docId}:${Date.now()}`, { order: order.totalMinor, holded: inv.totalMinor });
    throw new InvoiceNeedsAttention();
  }
  if (!inv.paid) await holded.markPaid(docId, order.totalMinor, order.paidAt!, order.currency);

  // 3. Email 3, once; then tell the owner's pages.
  const owner = await env.DB.tx(async (db) => {
    const o = await db.prepare('select user_id as "userId", status from orders where id = ? for update').bind(orderId).first<{ userId: string | null; status: Order['status'] }>();
    if (!o) return null;
    // An order canceled or refunded before now gets the invoice with neutral copy (no call to action): `closed` says which.
    const closed = o.status === 'cancelled' || o.status === 'refunded' ? { closed: o.status } : {};
    await enqueueEmailOnce(db, `email:order-confirmed:${orderId}`, { template: 'order-confirmed', orderId, ...closed });
    return o;
  });
  if (owner?.userId) publish(owner.userId, { type: 'order', orderId, status: owner.status, change: 'invoice' });
}

registerJob('holded-invoice', runHoldedInvoice);

/* ---------- email templates ---------- */

/** A file-name-safe invoice number ("F260001"; anything else becomes "-"). */
const safeName = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60);

// Email 3 to the account's email (cc the billing email when it differs, QA26), with the invoice PDF fetched from Holded now and never stored (R16). A removed order or
// a deleted account sends nothing.
registerEmailTemplate('order-confirmed', async (env, p): Promise<MailMessage[]> => {
  const order = await loadOrder(env.DB, String(p.orderId ?? ''));
  if (!order || !order.userId) return [];
  if (!order.holdedInvoiceId || !order.holdedInvoiceNumber) throw new InvoiceMissingError();
  const user = await env.DB.prepare('select email from users where id = ?').bind(order.userId).first<{ email: string }>();
  if (!user) return [];
  const pdf = await holdedFor(env).pdf('invoice', order.holdedInvoiceId);
  const closed = p.closed === 'cancelled' || p.closed === 'refunded' ? p.closed : null;
  const lines = await orderLines(env.DB, order.id);
  const settings = await currentSettings(env);
  // A private person (plan 3b) sees the total with VAT and the withdrawal period, which ends WITHDRAWAL_DAYS after payment.
  const person = order.billingSnapshot.kind === 'private';
  const mail = closed ? closedOrderInvoiceEmail({ number: order.number, closed }) : orderConfirmedEmail({
    number: order.number,
    lines: lines.map((l) => ({ name: l.name, size: l.size, kind: l.kind, amount: formatMinor(l.amountMinor, order.currency) })),
    // QB5: the VAT row between the lines and the total incl. VAT ("VAT 21%"), so the figures add up.
    vat: person && order.taxRatePct > 0 ? { label: `VAT ${order.taxRatePct}%`, amount: formatMinor(order.taxMinor, order.currency) } : null,
    totalLabel: person ? 'Total, incl. VAT' : 'Total, ex. VAT',
    total: formatMinor(person ? order.totalMinor : order.netMinor, order.currency),
    private: person ? { until: dayText(withdrawalEndDate(order.paidAt ?? order.createdAt), true) } : null,
    inputsUrl: `${env.SITE_URL}/account/orders#order-${order.id}`,
    termsUrl: `${env.SITE_URL}/terms`,
    invoiceNumber: order.holdedInvoiceNumber,
    guarantee: lines.some((l) => l.guaranteeOffered),
    // As the order was sold (plan 4: frozen at creation; the live settings' inputs for an order from before).
    guaranteeDays: order.guaranteeDays,
    inputs: inputsRange({ inputs: orderInputs(order, settings) }),
  });
  // Finance needs the invoice (QA26): the billing address is copied when it is not the account's own.
  const billing = order.billingSnapshot.billingEmail?.trim();
  const cc = billing && billing.toLowerCase() !== user.email.toLowerCase() ? [billing] : undefined;
  return [{
    to: user.email, ...(cc ? { cc } : {}), subject: mail.subject, html: mail.html, text: mail.text, tags: ['order-confirmed'],
    attachments: [{ name: `invoice-${safeName(order.holdedInvoiceNumber)}.pdf`, contentBase64: Buffer.from(pdf).toString('base64') }],
  }];
});

// P4: a paid Checkout Session that was not the order's current payment (queued by the webhook).
registerEmailTemplate('other-paid-session', async (env, p): Promise<MailMessage[]> => {
  const orderId = typeof p.orderId === 'string' ? p.orderId : null;
  const order = orderId ? await env.DB.prepare('select number, status from orders where id = ?').bind(orderId).first<{ number: number; status: string }>() : null;
  const mail = otherPaidSessionEmail({ orderId, number: order?.number ?? null, status: order?.status ?? null, sessionId: String(p.sessionId ?? '') });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'other-paid-session'] }));
});

// P8/PF3: the invoice job stopped for a person: an invoice that may exist without its id, or Holded's total (draft or
// numbered) differs from the order's.
registerEmailTemplate('invoice-attention', async (env, p): Promise<MailMessage[]> => {
  const order = await loadOrder(env.DB, String(p.orderId ?? ''));
  if (!order) return [];
  const reason = p.reason === 'total' || p.reason === 'draft-total' ? p.reason : 'unknown';
  const holdedTotal = typeof p.holdedTotalMinor === 'number' ? formatMinor(p.holdedTotalMinor, order.currency) : null;
  const mail = invoiceAttentionEmail({
    orderId: order.id, number: order.number, reason, invoiceNumber: order.holdedInvoiceNumber,
    orderTotal: formatMinor(order.totalMinor, order.currency), holdedTotal,
  });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'invoice-attention'] }));
});

// QA37: a payment landed on an order whose account was already deleted (queued by markPaid). Sent while the order still has
// no account.
registerEmailTemplate('paid-after-deletion', async (env, p): Promise<MailMessage[]> => {
  const order = await env.DB.prepare('select id, number, user_id as "userId" from orders where id = ?').bind(String(p.orderId ?? '')).first<{ id: string; number: number; userId: string | null }>();
  if (!order || order.userId) return [];
  const mail = paidAfterDeletionEmail({ orderId: order.id, number: Number(order.number) });
  return adminAddresses(env).map((to) => ({ to, subject: mail.subject, html: mail.html, text: mail.text, tags: ['admin', 'paid-after-deletion'] }));
});
