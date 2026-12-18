import type { Size } from '../../src/lib/quoteView';
import { claimClosesDays } from '../../src/lib/orderView';

export type Email = { subject: string; preheader: string; html: string; text: string };

export const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const NAVY = '#0B1F3A';
export const TEAL = '#0F766E';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

export type Block = { html: string };
export const p = (inner: string): Block => ({
  html: `<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:${NAVY};">${inner}</p>`,
});
const button = (label: string, href: string): Block => ({
  html: `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 24px;"><tr><td style="background:${TEAL};border-radius:6px;"><a href="${esc(href)}" style="display:inline-block;padding:12px 20px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(label)}</a></td></tr></table>`,
});
export const small = (inner: string): Block => ({
  html: `<p style="margin:0 0 8px;font-size:14px;line-height:21px;color:#51627a;">${inner}</p>`,
});

/**
 * Where the mailer puts the Email activity footer line (worker/lib/emailActivity.ts), after every block (so after the marketing
 * footer). The mailer replaces it with the line for a person who has Email activity on, and removes it otherwise.
 */
export const ACTIVITY_MARK = '<!--datonum:email-activity-->';

export function layout(preheader: string, blocks: Block[]): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#ffffff;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#ffffff;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;font-family:${FONT};color:${NAVY};">
<tr><td style="padding:0 0 24px;font-size:20px;line-height:24px;font-weight:700;color:${NAVY};">Datonum</td></tr>
<tr><td>
${blocks.map((b) => b.html).join('\n')}
${ACTIVITY_MARK}
</td></tr>
</table>
</td></tr></table>
</body></html>`;
}

/**
 * The footer of a marketing email (plan 4, Task 12; copy-task-12.md, verbatim): why the person gets it and the unsubscribe link.
 * Used only by marketing email; `html` is a small block (the link is an anchor on "Unsubscribe"), `text` the plain line.
 */
export function marketingFooter(unsubscribeUrl: string): { block: Block; text: string } {
  const why = "You're getting this because you said yes to tips and offers from Datonum, or you're a client of ours.";
  return {
    block: small(`${esc(why)} <a href="${esc(unsubscribeUrl)}" style="color:${TEAL};">Unsubscribe</a>`),
    text: `${why} Unsubscribe: ${unsubscribeUrl}`,
  };
}

/** Splits a 6-digit code into two groups of three: 482913 -> 482 913. */
const spaced = (code: string) => (/^\d{6}$/.test(code) ? `${code.slice(0, 3)} ${code.slice(3)}` : code);

export function signInCodeEmail(code: string): Email {
  const shown = spaced(code);
  const preheader = 'It works for 10 minutes.';
  const html = layout(preheader, [
    p('Your code is:'),
    {
      html: `<p style="margin:0 0 16px;font-family:'DM Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:32px;line-height:40px;letter-spacing:2px;font-weight:600;color:${NAVY};">${esc(shown)}</p>`,
    },
    p('Type it on the page where you asked for it. It works for 10 minutes and only once.'),
    small('You didn’t ask for a code? Ignore this email. Nobody can sign in without it.'),
  ]);
  const text = `Datonum

Your code is:

${shown}

Type it on the page where you asked for it. It works for 10 minutes and only once.

You didn’t ask for a code? Ignore this email. Nobody can sign in without it.
`;
  return { subject: `Your Datonum sign-in code: ${shown}`, preheader, html, text };
}

export function changeEmailCodeEmail(code: string): Email {
  const shown = spaced(code);
  const preheader = 'It works for 10 minutes.';
  const html = layout(preheader, [
    p('Your code is:'),
    {
      html: `<p style="margin:0 0 16px;font-family:'DM Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:32px;line-height:40px;letter-spacing:2px;font-weight:600;color:${NAVY};">${esc(shown)}</p>`,
    },
    p('Type it on the Profile page where you asked to use this address. It works for 10 minutes and only once.'),
    small('You didn’t ask for this? Ignore this email. Nothing changes.'),
  ]);
  const text = `Datonum

Your code is:

${shown}

Type it on the Profile page where you asked to use this address. It works for 10 minutes and only once.

You didn’t ask for this? Ignore this email. Nothing changes.
`;
  return { subject: `Confirm your new Datonum email: ${shown}`, preheader, html, text };
}

/** "ros@acme.io" -> "r…@acme.io": enough to recognise the address, not enough to publish it. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@');
  return at < 1 ? email : `${email.slice(0, 1)}…${email.slice(at)}`;
}

/** Sent to the OLD address after a change. One action: reply if it was not you. No links. */
export function emailChangedEmail(newEmail: string): Email {
  const masked = maskEmail(newEmail);
  const preheader = 'If this wasn’t you, reply to this email.';
  const html = layout(preheader, [
    p(`The email on your Datonum account is now <span style="font-family:'DM Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;">${esc(masked)}</span>.`),
    p('If you didn’t do this, reply to this email and we’ll help you secure the account.'),
  ]);
  const text = `Datonum

The email on your Datonum account is now ${masked}.

If you didn’t do this, reply to this email and we’ll help you secure the account.
`;
  return { subject: 'Your Datonum email was changed', preheader, html, text };
}

const MONO = "font-family:'DM Mono',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;";
const FULL_FOOTER = 'You got this because you scanned a workflow on datonum.com and asked for the report.';
const OWN = 'You can make the changes yourself from the report. If you’d rather we do it, ';
const CUSTOM_ASK = 'We reply with a fixed quote within 1 working day.';

/** The custom-size request: the link in HTML, the bare URL on its own line in plain text (no period glued to it). */
const customAskHtml = (lead: string, url: string) => p(`${lead} <a href="${esc(url)}" style="color:${TEAL};">Send a custom-size request</a>. ${CUSTOM_ASK}`);
const customAskText = (lead: string, url: string) => `${lead} Send a custom-size request:\n\n${url}\n\n${CUSTOM_ASK}`;

/** One workflow with hotspots: the report link goes to that workflow. */
export function fullReportEmail(o: {
  fileName: string;
  hotspots: number;
  size: Size | 'custom';
  /** Price of the fix for S, M and L. Not used for a custom size. */
  price: string;
  reportUrl: string;
  /** The custom-size request page, for a custom size. */
  customUrl?: string;
}): Email {
  const name = o.fileName.replace(/\.json$/i, '');
  const noun = o.hotspots === 1 ? 'cost hotspot' : 'cost hotspots';
  const each = o.hotspots === 1 ? 'the hotspot' : `each of the ${o.hotspots} hotspots`;
  const custom = o.size === 'custom';
  const preheader = custom ? 'Bigger than our L size. We quote the fix.' : `Size ${o.size}. The fix is ${o.price}.`;
  const intro = `Here is the full report for ${o.fileName}. For ${each} it shows the node, why it adds to your bill and what to change.`;
  const customUrl = o.customUrl ?? '';
  const customLead = `${OWN}this workflow is bigger than our L size, so we price the fix from your scan.`;
  const priceLine = `${OWN}the fix for this size is ${o.price}, tested on your past inputs.`;
  const html = layout(preheader, [
    p(`Here is the full report for <span style="${MONO}">${esc(o.fileName)}</span>. For ${esc(each)} it shows the node, why it adds to your bill and what to change.`),
    button('Open the report', o.reportUrl),
    custom ? customAskHtml(esc(customLead), customUrl) : p(esc(priceLine)),
    small(FULL_FOOTER),
  ]);
  const text = `Datonum

${intro}

Open the report: ${o.reportUrl}

${custom ? customAskText(customLead, customUrl) : priceLine}

${FULL_FOOTER}
`;
  return { subject: `Full report: ${o.hotspots} ${noun} in ${name}`, preheader, html, text };
}

/** Several workflows with hotspots saved together: one email, one button to the account page where they all are. */
export function fullReportsEmail(o: {
  reports: { fileName: string; hotspots: number; size: Size | 'custom' }[];
  accountUrl: string;
  customUrl: string;
}): Email {
  const k = o.reports.length;
  const n = o.reports.reduce((sum, r) => sum + r.hotspots, 0);
  const anyCustom = o.reports.some((r) => r.size === 'custom');
  const anyPriced = o.reports.some((r) => r.size !== 'custom');
  const preheader = `${k} workflows, ${n} cost hotspots.`;
  const intro = `Here is the full report for the ${k} workflows you scanned. For each hotspot it shows the node, why it adds to your bill and what to change.`;
  const priceLine = `${OWN}the price of each fix is in the report. We test every fix on your past inputs.`;
  const quoteLead = anyPriced ? 'Workflows bigger than our L size get a quote instead.' : 'You can make the changes yourself from the report. Workflows bigger than our L size get a quote instead.';
  const blocks: Block[] = [p(esc(intro)), button('Open the report', o.accountUrl)];
  if (anyPriced) blocks.push(p(esc(priceLine)));
  if (anyCustom) blocks.push(customAskHtml(esc(quoteLead), o.customUrl));
  blocks.push(small(FULL_FOOTER));
  const html = layout(preheader, blocks);
  const parts = [`Datonum`, intro, `Open the report: ${o.accountUrl}`];
  if (anyPriced) parts.push(priceLine);
  if (anyCustom) parts.push(customAskText(quoteLead, o.customUrl));
  parts.push(FULL_FOOTER);
  return { subject: `Full report: ${n} cost hotspots in ${k} workflows`, preheader, html, text: parts.join('\n\n') + '\n' };
}

/**
 * Admin notice: a background job gave up after its last retry (worker/lib/jobs.ts). Sent directly, not through the job
 * queue (P43), to every ADMIN_EMAILS address. Names the job id and kind only: no payload, no client data.
 */
export function jobFailedEmail(jobId: number, kind: string): Email {
  const preheader = `Job #${jobId} (${kind}) failed after its last retry.`;
  const html = layout(preheader, [
    p(`Job <span style="${MONO}">#${esc(String(jobId))}</span> (<span style="${MONO}">${esc(kind)}</span>) failed after its last retry. It will not run again by itself.`),
    p('Check the server log and the jobs table, fix the cause, then queue the work again by hand.'),
  ]);
  const text = `Datonum

Job #${jobId} (${kind}) failed after its last retry. It will not run again by itself.

Check the server log and the jobs table, fix the cause, then queue the work again by hand.
`;
  return { subject: `Job failed: ${kind} #${jobId}`, preheader, html, text };
}

/* ---------- plan 3, Task 7: email 3 and two admin notices ---------- */

const row = (label: string, amount: string): string =>
  `<tr><td style="padding:8px 0;border-top:1px solid #E2E8EE;font-size:14px;color:#4A6075;">${esc(label)}</td><td style="padding:8px 0;border-top:1px solid #E2E8EE;font-size:14px;text-align:right;color:${NAVY};${MONO}">${esc(amount)}</td></tr>`;

/** "flow-0.json" → "flow-0": the board shows the workflow without its file extension. */
const workflowName = (name: string) => name.replace(/\.json$/i, '');

/**
 * Email 3, "Order confirmed" (board Emails #3), after payment once the Holded invoice exists; the invoice PDF goes with it
 * as an attachment (the email job adds it). Amounts are already formatted with formatMinor; `total` goes under `totalLabel`:
 * the net ("Total, ex. VAT") for a business, the total with VAT ("Total, incl. VAT") for a private person (plan 3b).
 * The guarantee sentence shows only when a line carries the payback guarantee. `private` (a private person's order, plan 3b)
 * adds the withdrawal block after the inputs request, with the last day of the withdrawal period (`until`, already formatted).
 * `vat` (plan 3b, QB5): a row between the lines and a total that includes VAT, so the figures add up. `inputs` ("10–20") and
 * `guaranteeDays` (90) are the order's own, as sold (plan 4: frozen at creation; the live settings' for an order from before).
 */
export function orderConfirmedEmail(o: {
  number: number;
  lines: { name: string; size: string; kind: 'fix' | 'custom'; amount: string }[];
  vat: { label: string; amount: string } | null;
  totalLabel: 'Total, ex. VAT' | 'Total, incl. VAT';
  total: string;
  inputsUrl: string;
  termsUrl: string;
  invoiceNumber: string;
  guarantee: boolean;
  guaranteeDays: number;
  inputs: string;
  private: { until: string } | null;
}): Email {
  const preheader = `Next: send ${o.inputs} past inputs for each workflow.`;
  const label = (l: (typeof o.lines)[number]) => (l.kind === 'custom' ? workflowName(l.name) : `${workflowName(l.name)} · Size ${l.size}`);
  const need = `${o.inputs} past inputs for each workflow, so we can test the fixed copies. Pick them from n8n or upload files in your account.`;
  const invoice = `Your invoice ${o.invoiceNumber} is attached.`;
  const withdraw = o.private ? withdrawalBlock(o.private.until) : null;
  const html = layout(preheader, [
    p('Thanks for the order. Here’s what you bought:'),
    {
      html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin:0 0 16px;">${o.lines
        .map((l) => row(label(l), l.amount))
        .join('')}${o.vat ? row(o.vat.label, o.vat.amount) : ''}${row(o.totalLabel, o.total)}</table>`,
    },
    p(`<b>One thing we need from you:</b> ${esc(need)}`),
    button('Send past inputs', o.inputsUrl),
    ...(withdraw ? [p(withdraw.html)] : []),
    small(`${esc(invoice)}${o.guarantee ? ` ${o.guaranteeDays}-day payback guarantee: see the <a href="${esc(o.termsUrl)}" style="color:${TEAL};">Terms</a>.` : ''}`),
  ]);
  const text = `Datonum

Thanks for the order. Here’s what you bought:

${o.lines.map((l) => `${label(l)}  ${l.amount}`).join('\n')}
${o.vat ? `${o.vat.label}  ${o.vat.amount}\n` : ''}${o.totalLabel}  ${o.total}

One thing we need from you: ${need}

Send past inputs: ${o.inputsUrl}

${withdraw ? `${withdraw.text}\n\n` : ''}${invoice}${o.guarantee ? ` ${o.guaranteeDays}-day payback guarantee: see the Terms (${o.termsUrl}).` : ''}
`;
  return { subject: `Order #${o.number} confirmed`, preheader, html, text };
}

/** Where a private person can write to withdraw (email 3's withdrawal block). */
const LEGAL_EMAIL = 'legal@datonum.com';

/** Email 3's withdrawal block for a private person (plan 3b): the last day to withdraw, the two ways to do it and what it costs. */
function withdrawalBlock(until: string): { html: string; text: string } {
  const lead = `You asked us to start the work right away. You can withdraw from this order until ${until}. Use “Withdraw from contract” on the order page, or email `;
  const tail = '. Once we deliver the fixed workflow, you can’t withdraw anymore. If you withdraw before that, you pay for the work done up to that point.';
  return {
    html: `${esc(lead)}<a href="mailto:${LEGAL_EMAIL}" style="color:${TEAL};">${LEGAL_EMAIL}</a>${esc(tail)}`,
    text: `${lead}${LEGAL_EMAIL}${tail}`,
  };
}

/**
 * The order-received email (plan 3b, QB4: art. 8(7)(b) LGDCU/CRD), sent to a private person when the payment is recorded,
 * without waiting for the Holded invoice: the consent to start at once and the withdrawal period, ending `until` (formatted).
 */
export function orderReceivedEmail(o: { number: number; until: string }): Email {
  const withdraw = withdrawalBlock(o.until);
  const thanks = 'Thanks for your order.';
  const follows = 'Your invoice follows in a separate email.';
  const preheader = `You can withdraw from this order until ${o.until}.`;
  const html = layout(preheader, [p(esc(thanks)), p(withdraw.html), p(esc(follows))]);
  const text = `Datonum\n\n${thanks}\n\n${withdraw.text}\n\n${follows}\n`;
  return { subject: `We received your order #${o.number}`, preheader, html, text };
}

/**
 * Email 3 for an order already canceled or refunded when the invoice email was queued (the client canceled, or the admin
 * refunded, before the invoice job finished): the invoice PDF goes with it (the email job adds it), with neutral copy and no
 * call to action.
 */
export function closedOrderInvoiceEmail(o: { number: number; closed: 'cancelled' | 'refunded' }): Email {
  const ref = `#${o.number}`;
  const body = o.closed === 'cancelled'
    ? `Here’s the invoice for order ${ref}. The order was canceled, so you don’t need to do anything else.`
    : `Here’s the invoice for order ${ref}. The order was refunded, and the credit note comes in a separate email. You don’t need to do anything else.`;
  const preheader = `Here’s the invoice for order ${ref}.`;
  return { subject: `Your invoice for order ${ref}`, preheader, html: layout(preheader, [p(esc(body))]), text: `Datonum\n\n${body}\n` };
}

/**
 * Admin notice (P4): Stripe reported a paid Checkout Session that is not the order's current payment, or that paid an order
 * no longer waiting for one. Nothing changed on the order; Ros checks Stripe and refunds by hand. Ids only, no client data.
 */
export function otherPaidSessionEmail(o: { orderId: string | null; number: number | null; status: string | null; sessionId: string }): Email {
  const order = o.number !== null ? `order #${o.number}` : 'an order we can’t find';
  const preheader = 'Check it in Stripe. The client may have paid twice.';
  const lines = [
    `Stripe says a checkout session for ${order} was paid, but it isn’t the payment that order is waiting for. We didn’t change the order.`,
    `Session: ${o.sessionId}`,
    ...(o.orderId ? [`Order: ${o.orderId}${o.status ? ` (${o.status})` : ''}`] : []),
    'Check the payment in Stripe. If the client paid twice, refund this session there.',
  ];
  const html = layout(preheader, [
    p(esc(lines[0]!)),
    p(`Session: <span style="${MONO}">${esc(o.sessionId)}</span>`),
    ...(o.orderId ? [p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>${o.status ? ` (${esc(o.status)})` : ''}`)] : []),
    p(esc(lines.at(-1)!)),
  ]);
  return { subject: o.number !== null ? `Extra payment on order #${o.number}` : 'Extra payment for an unknown order', preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/** Where the SQL for setting ids and re-queuing a stopped job is (it notifies the runner, which never polls). */
const REQUEUE_HOWTO = 'The SQL for this, including the re-queue that wakes the job runner, is in docs/launch.md, section 6, step 3.';

/**
 * A stopped job queued again from psql: back to `queued` and a `jobs` notification, so the runner wakes now (it never polls;
 * an update without the notification waits for the next unrelated wake-up). Same query as docs/launch.md, section 6, step 3.
 */
export const requeueSql = (dedupeKey: string): string =>
  `with j as (update jobs set status = 'queued', attempts = 0, locked_until = null, last_error = null, run_at = (extract(epoch from clock_timestamp()) * 1000)::bigint where id = (select max(id) from jobs where dedupe_key = '${dedupeKey}' and status = 'failed') and not exists (select 1 from jobs where dedupe_key = '${dedupeKey}' and status = 'queued') returning id) select pg_notify('jobs', id::text) from j;`;

/**
 * Admin notice (P8/PF3): the Holded invoice for an order needs a person, and the job stopped. `unknown`: a run started
 * creating it but never saved its id, so it may exist in Holded (the job never creates a second one). `draft-total`: the
 * Holded draft's total differs from the order's, so it was not approved (no number). `total`: an invoice already numbered
 * has a different total. In both total cases no payment was recorded and the client's order email waits. Internal copy.
 */
export function invoiceAttentionEmail(o: {
  orderId: string; number: number; reason: 'unknown' | 'draft-total' | 'total'; invoiceNumber?: string | null; orderTotal?: string; holdedTotal?: string | null;
}): Email {
  const totals = o.orderTotal ? `Order total: ${o.orderTotal}. Holded total: ${o.holdedTotal ?? 'unknown'}.` : null;
  const preheader = o.reason === 'unknown' ? 'It may or may not be in Holded.' : o.reason === 'draft-total' ? 'The draft wasn’t numbered.' : 'Holded’s total differs from the order.';
  const lines =
    o.reason === 'unknown'
      ? [
          `We started creating the Holded invoice for order #${o.number}, but the job stopped before it saved the invoice. It may or may not be in Holded, so the job won’t try again by itself.`,
          `Order: ${o.orderId}`,
          `Search Holded for “Order #${o.number}”. If the invoice is there, set holded_invoice_id on the order and queue the job again. If it isn’t, clear holded_invoice_started_at and queue the job again.`,
        ]
      : o.reason === 'draft-total'
        ? [
            `The Holded draft for order #${o.number} has a different total from the order. We didn’t number it.`,
            `Order: ${o.orderId}`,
            ...(totals ? [totals] : []),
            'Check the lines and tax keys on the draft in Holded and correct them, then queue the job again: it numbers the invoice, records the payment and sends the client the order email. No payment is recorded and the client gets nothing until then.',
          ]
        : [
            `The Holded invoice${o.invoiceNumber ? ` ${o.invoiceNumber}` : ''} for order #${o.number} has a different total from the order.`,
            `Order: ${o.orderId}`,
            ...(totals ? [totals] : []),
            'Correct the invoice in Holded (a corrective invoice if it was already sent), then queue the job again. No payment is recorded and the client gets no order email until then.',
          ];
  lines.push(REQUEUE_HOWTO);
  const html = layout(preheader, [p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), ...lines.slice(2).map((l) => p(esc(l)))]);
  return { subject: `Invoice needs attention: order #${o.number}`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/* ---------- plan 3, Task 9: emails 4, 5 and 7 (board Emails) ---------- */

/** "a", "a and b", "a, b and c". */
const nameList = (names: string[]): string => (names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`);
const bold = (names: string[]): string => nameList(names.map((n) => `<b>${esc(n)}</b>`));

/**
 * Email 4, "Inputs reminder" (board Emails #4), three days after the request or when the admin sends it again. `days` is the
 * "[n]" of "Delivery takes [n] working days" (null leaves the sentence out when no figure is known); `inputs` the order's
 * past-inputs range ("10–20"), both as sold (plan 4, T2-r2).
 */
export function inputsReminderEmail(o: { number: number; names: string[]; days: string | null; inputs: string; inputsUrl: string }): Email {
  const many = o.names.length > 1;
  const preheader = `Order #${o.number} starts when they arrive.`;
  const delivery = o.days ? ` Delivery takes ${o.days} working days from the day they arrive.` : '';
  const need = `until we have ${o.inputs} past inputs${many ? ' for each' : ''}.`;
  const tip = 'Not sure which ones to pick? A mix of typical cases and a few unusual ones works best. Remove personal data first.';
  const html = layout(preheader, [
    p(`We can’t start the fix for ${bold(o.names)} ${need}${esc(delivery)}`),
    button('Send past inputs', o.inputsUrl),
    small(esc(tip)),
  ]);
  const text = `Datonum

We can’t start the fix for ${nameList(o.names)} ${need}${delivery}

Send past inputs: ${o.inputsUrl}

${tip}
`;
  return { subject: 'Reminder: we’re waiting for your inputs', preheader, html, text };
}

/** Email 5, "Delivered" (board Emails #5), when the order's status is set to Delivered. */
export function deliveredEmail(o: { names: string[]; tested: number; orderUrl: string }): Email {
  const many = o.names.length > 1;
  const preheader = 'Import it, then tell us it’s live.';
  const list = nameList(o.names);
  const intro = many
    ? `The fixed copies of ${list} are ready. We tested them on ${o.tested} of your past inputs, and they gave the same results on all ${o.tested}.`
    : `The fixed copy of ${list} is ready. We tested it on ${o.tested} of your past inputs, and it gave the same results on all ${o.tested}.`;
  const introHtml = many
    ? `The fixed copies of ${bold(o.names)} are ready. We tested them on ${o.tested} of your past inputs, and they gave the same results on all ${o.tested}.`
    : `The fixed copy of ${bold(o.names)} is ready. We tested it on ${o.tested} of your past inputs, and it gave the same results on all ${o.tested}.`;
  const steps = 'Importing takes a few minutes: the steps are on the order page. When the new workflow is live, click “It’s live”. The measurement week starts then.';
  const keep = 'Keep the old workflow for a week, switched off, in case you want to go back.';
  const html = layout(preheader, [p(introHtml), button('Download and import', o.orderUrl), p(esc(steps)), small(esc(keep))]);
  const text = `Datonum

${intro}

Download and import: ${o.orderUrl}

${steps}

${keep}
`;
  return { subject: many && o.names.length > 2 ? 'Your fixed workflows are ready' : `Your fixed ${list} ${many ? 'are' : 'is'} ready`, preheader, html, text };
}

/**
 * Email 6, "Measuring" (board Emails #6), after "It’s live". `date` is the day the measurement week ends, as the boards show
 * dates ("28 Dec", Europe/Madrid). `n8n` false (the order has no n8n connection) leaves out the clause about n8n numbers.
 */
export function liveEmail(o: { names: string[]; date: string; n8n: boolean; orderUrl: string }): Email {
  const list = nameList(o.names);
  const verb = o.names.length > 1 ? 'are' : 'is';
  const preheader = `Next result: ${o.date}.`;
  const intro = `Thanks, we see ${list} ${verb} live. We compare the 7 days before the change with the 7 days from today.`;
  const introHtml = `Thanks, we see ${bold(o.names)} ${verb} live. We compare the 7 days before the change with the 7 days from today.`;
  const ask = `On ${o.date} we’ll ask for your provider invoice or usage export for both weeks${o.n8n ? ', unless your n8n connection already gives us the numbers' : ''}.`;
  const html = layout(preheader, [p(introHtml), p(esc(ask)), p(`<a href="${esc(o.orderUrl)}" style="color:${TEAL};font-weight:600;">See the order</a>`)]);
  const text = `Datonum

${intro}

${ask}

See the order: ${o.orderUrl}
`;
  return { subject: 'Measuring your saving from today', preheader, html, text };
}

/**
 * The go-live reminder (plan 3b, Task 8; Ros, 13 Dec 2026), three days before the never-live close. `delivered` and `closeOn` are
 * Madrid days as the boards show them ("2 Dec"). `guarantee`: a line of the order carries the payback guarantee (of
 * `guaranteeDays`), which going live keeps and the close ends; without one neither sentence is there. Several workflows say
 * "copies", "they’re" and "If they aren’t" (QB9).
 */
export function goLiveReminderEmail(o: { names: string[]; delivered: string; closeOn: string; guarantee: boolean; guaranteeDays: number; orderUrl: string }): Email {
  const many = o.names.length > 1;
  const preheader = `Click “It’s live” by ${o.closeOn}.`;
  const lead = (names: string) =>
    `We delivered the fixed ${many ? 'copies' : 'copy'} of ${names} on ${o.delivered}. Once ${many ? 'they’re' : 'it’s'} running, click “It’s live” on the order page by ${o.closeOn}. That starts the measurement week.${o.guarantee ? ` It also keeps your ${o.guaranteeDays}-day payback guarantee.` : ''}`;
  const close = `If ${many ? 'they aren’t' : 'it isn’t'} marked live by then, we’ll close the order.${o.guarantee ? ' After that, the guarantee no longer applies.' : ''}`;
  const html = layout(preheader, [p(lead(bold(o.names))), p(esc(close)), button('Open the order', o.orderUrl)]);
  const text = `Datonum

${lead(nameList(o.names))}

${close}

Open the order: ${o.orderUrl}
`;
  return { subject: many ? 'Are your fixed workflows live?' : 'Is your fixed workflow live?', preheader, html, text };
}

/**
 * The never-live close (plan 3b, Task 8): the order closed at goLiveDeadline (the end of the 14th day after delivery, Madrid
 * time) without "It’s live", by the timer or by the admin. `guarantee` as in goLiveReminderEmail. The deliverables stay on
 * the order page. Several workflows say "They weren’t" (QB9).
 */
export function neverLiveClosedEmail(o: { number: number; names: string[]; delivered: string; guarantee: boolean; guaranteeDays: number; orderUrl: string }): Email {
  const many = o.names.length > 1;
  const lead = (names: string) =>
    `We delivered ${names} on ${o.delivered}. ${many ? 'They weren’t' : 'It wasn’t'} marked live within 14 days, so we closed the order.${o.guarantee ? ` The ${o.guaranteeDays}-day payback guarantee no longer applies.` : ''}`;
  const keep = many ? 'The fixed workflows and their report stay in your account.' : 'The fixed workflow and its report stay in your account.';
  const html = layout(keep, [p(lead(bold(o.names))), p(esc(keep)), button('Open the order', o.orderUrl)]);
  const text = `Datonum

${lead(nameList(o.names))}

${keep}

Open the order: ${o.orderUrl}
`;
  return { subject: `Order #${o.number} is closed`, preheader: keep, html, text };
}

/**
 * Email 7, "Done" (board Emails #7). Amounts are already formatted with formatMinor. `weeks` is how many weeks were measured:
 * "Week after" is then the average weekly cost. `saving` false (nothing saved, or a loss) leaves out "Saved per week" and the
 * payback sentence and says so plainly.
 */
export function resultEmail(o: {
  names: string[]; weeks: number; weekBefore: string; weekAfter: string; savedPerWeek: string; price: string; paybackWeeks: number | null; saving: boolean; orderUrl: string;
}): Email {
  const list = nameList(o.names);
  const weeks = o.paybackWeeks === null ? '' : `${o.paybackWeeks} ${o.paybackWeeks === 1 ? 'week' : 'weeks'}`;
  const measured = o.weeks === 1 ? 'the week' : 'the weeks';
  const subject = o.saving ? `The result for ${list}: ${o.savedPerWeek} saved a week` : `The result for ${list}`;
  const preheader = o.saving ? `It pays back its ${o.price} in about ${weeks}.` : `Here are the numbers from ${measured} we measured.`;
  const body = o.saving
    ? `At this rate the fix pays back its price in about ${weeks}. The numbers come from your provider’s invoice for the same model and API key.`
    : `We didn’t measure a saving in ${measured} after the change. The numbers come from your provider’s invoice for the same model and API key.`;
  const scan = 'Other workflows to look at? Scanning is free.';
  const after = o.weeks === 1 ? 'Week after' : 'Average week after';
  const rows = [['Week before', o.weekBefore], ['' + after, o.weekAfter], ...(o.saving ? [['Saved per week', o.savedPerWeek]] : [])] as [string, string][];
  const html = layout(preheader, [
    {
      html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin:0 0 16px;">${rows.map(([l, v]) => row(l, v)).join('')}</table>`,
    },
    p(esc(body)),
    button('See the full result', o.orderUrl),
    small(esc(scan)),
  ]);
  const text = `Datonum

${rows.map(([l, v]) => `${l}  ${v}`).join('\n')}

${body}

See the full result: ${o.orderUrl}

${scan}
`;
  return { subject, preheader, html, text };
}

/* ---------- plan 3b, Task 6: withdrawal by a private person ---------- */

/**
 * The acknowledgement of a withdrawal on a durable medium (art. 11a CRD), to the account email (the billing email copied when
 * it differs). `at` is the withdrawal time as "13 Dec 2026, 14:05 (Madrid time)"; `refund` says whether the whole total is on
 * its way (`full`, withdrawn before any input) or we refund the share for work not done (`share`, art. 14(3)).
 */
/**
 * The withdrawal acknowledgement's refund sentence: `full` the whole total refunded now; `rest` what is left after an earlier
 * refund; `none` nothing left to refund; `share` (after inputs) the part for work not done, decided by a person.
 */
export type WithdrawalAckRefund = 'full' | 'rest' | 'none' | 'share';

const WITHDRAWAL_ACK_REFUND: Record<WithdrawalAckRefund, string> = {
  full: 'We’ve canceled the order and are refunding the full amount to the card you paid with.',
  rest: 'We’ve canceled the order and are refunding the rest of what you paid to the card you paid with.',
  none: 'We’ve canceled the order. There’s nothing left to refund.',
  share: 'We’ve canceled the order. Within 14 days, we’ll refund the part of the price for work we hadn’t done yet and email you the amount.',
};

export function withdrawalAckEmail(o: { number: number; at: string; name: string; refund: WithdrawalAckRefund }): Email {
  const lead = `You withdrew from order #${o.number} on ${o.at}. Name on the order: ${o.name}.`;
  const refund = WITHDRAWAL_ACK_REFUND[o.refund];
  const keep = 'Keep this email as your confirmation.';
  const preheader = `You withdrew from order #${o.number}.`;
  return {
    subject: `We received your withdrawal from order #${o.number}`,
    preheader,
    html: layout(preheader, [p(esc(lead)), p(esc(refund)), p(esc(keep))]),
    text: `Datonum\n\n${lead}\n\n${refund}\n\n${keep}\n`,
  };
}

/** How the admin refunds a withdrawal (both admin notices). */
const WITHDRAWAL_REFUND_HOWTO = 'Refund with reason "withdrawal" and the amount in amountMinor (POST /api/admin/orders/:id/refund); the site refunds nothing by itself for a withdrawal after inputs. The law gives 14 days from the withdrawal to refund (TRLGDCU art. 107); the client pays only for the work done up to the withdrawal (art. 108.3).';

/** Admin notice (plan 3b, Task 6): a private person withdrew after sending inputs. Ros decides the share and refunds it. Internal copy. */
export function withdrawalAdminEmail(o: { orderId: string; number: number; at: string }): Email {
  const lines = [
    `A private client withdrew from order #${o.number} on ${o.at}, after sending inputs. The order is canceled and the work stops.`,
    `Order: ${o.orderId}`,
    `Work out the price of the work not done yet. ${WITHDRAWAL_REFUND_HOWTO} We remind you on day 10 if no withdrawal refund is recorded.`,
  ];
  const preheader = 'Decide the refund and send it within 14 days.';
  const html = layout(preheader, [p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(esc(lines[2]!))]);
  return { subject: `Withdrawal after inputs: order #${o.number}`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/** Admin notice (plan 3b, Task 6): 10 days after a withdrawal after inputs, no withdrawal refund is recorded. Internal copy. */
export function withdrawalRefundDueEmail(o: { orderId: string; number: number; at: string }): Email {
  const lines = [
    `Order #${o.number}: the client withdrew on ${o.at} and no withdrawal refund is recorded yet. It is due within 14 days of the withdrawal.`,
    `Order: ${o.orderId}`,
    WITHDRAWAL_REFUND_HOWTO,
  ];
  const preheader = 'The refund is due within 14 days of the withdrawal.';
  const html = layout(preheader, [p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(esc(lines[2]!))]);
  return { subject: `Refund due for withdrawal: order #${o.number}`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/* ---------- plan 3, Task 11: email 8 and the refund notices to the admin ---------- */

export type RefundReason = 'guarantee' | 'partial' | 'cancelled' | 'no_inputs' | 'withdrawal' | 'other';

/** Why the refund happened, after "We’ve refunded …" (the guarantee's sentence, board Emails #8, is in refundEmail with the order's period; these are not on the board). */
const REFUND_WHY: Record<Exclude<RefundReason, 'guarantee'>, string> = {
  cancelled: 'You canceled the order before sending inputs, so we refunded it in full. The corrective invoice is attached.',
  no_inputs: 'We didn’t get your past inputs within 60 days of payment, so we closed the order and refunded it. The corrective invoice is attached.',
  /** Plan 3b, Task 6: a private person withdrew (the whole total before inputs, the admin's share after). */
  withdrawal: 'You withdrew from the order, so we refunded the amount above. The corrective invoice is attached.',
  partial: 'The corrective invoice is attached.',
  other: 'The corrective invoice is attached.',
};

/**
 * Email 8, "Refund" (board Emails #8), once the refund is through Stripe and the Holded credit note exists; the credit note
 * PDF goes with it (the email job adds it). `amount` is already formatted with formatMinor. The board's last line (what
 * changed in how the workflow runs) belongs to a guarantee refund only; its sentence names the order's period (`guaranteeDays`).
 */
export function refundEmail(o: { number: number; amount: string; reason: RefundReason; guaranteeDays: number }): Email {
  const subject = `Refund for order #${o.number} sent`;
  const preheader = `${o.amount} back to your card.`;
  const banks = 'to the card you paid with. Banks usually show it within 5–10 working days.';
  const why = o.reason === 'guarantee'
    ? `The fix saved less than its price within ${o.guaranteeDays} days, so the guarantee applied. You keep the fixed workflow. The corrective invoice is attached.`
    : REFUND_WHY[o.reason];
  const ask = o.reason === 'guarantee' ? 'If you tell us what changed in how the workflow runs, it helps us get the next estimate closer.' : null;
  const html = layout(preheader, [p(`We’ve refunded <b>${esc(o.amount)}</b> ${esc(banks)}`), p(esc(why)), ...(ask ? [small(esc(ask))] : [])]);
  const text = `Datonum

We’ve refunded ${o.amount} ${banks}

${why}
${ask ? `\n${ask}\n` : ''}`;
  return { subject, preheader, html, text };
}

/**
 * Admin notice (P29): a client asked for the guarantee refund. The server checked terms §9 first. `mixed`: the order has
 * several lines, so the saving was not checked against the price (QA34). Internal copy.
 */
export function claimFiledEmail(o: {
  orderId: string; number: number; message: string | null; saved: string; price: string; refund: string | null; mixed: boolean; savingChecked: boolean; weeks: number;
  /** The order's guarantee period (plan 4): the window runs from that day to 30 days later. */
  guaranteeDays: number;
}): Email {
  const d = o.guaranteeDays;
  const checks = `sizes, spend proof, go-live, the ${d} to ${claimClosesDays({ guaranteeDays: d })} day window${o.savingChecked ? ', the saving below the price' : ''}`;
  const lines = [
    `The client of order #${o.number} asked for the payback guarantee refund. The order passed the checks the site can make (${checks}).`,
    `Order: ${o.orderId}`,
    `Saved so far: ${o.saved} over ${o.weeks} ${o.weeks === 1 ? 'week' : 'weeks'} entered. Price of the covered fixes: ${o.price}.`,
    // QA34: the site measures the order, the terms guarantee each fix; with several lines the saving was not checked.
    ...(o.mixed ? ['Mixed order: check the saving per fix.'] : []),
    // QA36: fewer weeks than the guarantee period: the saving was not checked either.
    ...(!o.savingChecked && !o.mixed ? [`The weeks entered don’t cover the ${d} days, so the site didn’t check the saving: check the ${d} days of provider invoices.`] : []),
    'Check what the site can’t: the AI nodes, models, prompts and schedule unchanged, and the invoices sent.',
    // No covered line any more (the spend proof changed since): no default, never a $0 figure.
    o.refund !== null
      ? `If it applies, refund with reason "guarantee" (POST /api/admin/orders/:id/refund): without amountMinor that refunds ${o.refund}, VAT included (the covered fixes). Give amountMinor for any other amount.`
      : 'No fix is covered by the guarantee now, so there is no default amount. Enter the amount by hand (amountMinor) if it applies.',
    ...(o.message ? [`Their message: ${o.message}`] : ['No message.']),
  ];
  const html = layout('A guarantee claim to check.', [
    p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), ...lines.slice(2).map((l) => p(esc(l))),
  ]);
  return { subject: `Guarantee claim: order #${o.number}`, preheader: 'A guarantee claim to check.', html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/**
 * Admin notice: a refund stopped for a person. `credit-note`: the Holded credit note may exist without its id (the job never
 * creates a second one); `credit-total`: the credit-note draft's total in Holded is not the refund's lines, so it was not
 * approved (its id is saved); `stripe-refused`: Stripe refused the refund for good (nothing refunded, the row no longer
 * counts); `stripe-failed`: Stripe accepted the refund, then reported it failed (the money did not go back, the row no
 * longer counts); `no-payment`: the order has no Stripe payment to refund. Internal copy.
 * `creditNote` (`stripe-failed` only, read from the refund row when the email is sent, plan 3b Task 9: C1): the refund already
 * has a Holded credit note (approved, or a draft whose number is not known), so the advice is the retry route, which reuses it,
 * never the order refund route, which would issue a second one. `creditNoteMaybe` (QB10): no id was saved but the credit
 * note's creation started (the marker), so one may exist in Holded: check Holded first, then the same retry route.
 */
export function refundAttentionEmail(o: {
  orderId: string; refundId: string; number: number; amount: string;
  reason: 'credit-note' | 'credit-total' | 'stripe-refused' | 'stripe-failed' | 'no-payment' | 'invoice-wait';
  expected?: string | null; holdedTotal?: string | null; creditNote?: { number: string | null } | null; creditNoteMaybe?: boolean;
}): Email {
  const first =
    o.reason === 'invoice-wait'
      ? `The refund of ${o.amount} for order #${o.number} went through Stripe, so the money is back with the client. The Holded credit note waits for the order’s invoice, which isn’t in Holded yet, so the job stopped.`
      : o.reason === 'credit-note'
      ? `The refund of ${o.amount} for order #${o.number} went through Stripe, but the job stopped before it saved the Holded credit note. It may or may not be in Holded, so the job won’t try again by itself.`
      : o.reason === 'credit-total'
      ? `The refund of ${o.amount} for order #${o.number} went through Stripe, but the Holded credit-note draft has a different total from the refund. We didn’t number it.`
      : o.reason === 'stripe-refused'
        ? `Stripe refused the refund of ${o.amount} for order #${o.number}. Nothing was refunded, and this refund no longer counts against the order’s total.`
      : o.reason === 'stripe-failed'
        ? `Stripe reports that the refund of ${o.amount} for order #${o.number} failed after it was accepted. The money didn’t go back to the client, and this refund no longer counts against the order’s total.`
        : `Order #${o.number} has no Stripe payment to refund ${o.amount} from. Nothing was refunded.`;
  const totals = o.reason === 'credit-total' ? `Refund total: ${o.expected ?? o.amount}. Holded draft total: ${o.holdedTotal ?? 'unknown'}.` : null;
  const next =
    o.reason === 'invoice-wait'
      ? `Once the invoice exists (see the invoice job’s own notice for that order), queue the refund again in psql: ${requeueSql(`refund:${o.refundId}`)} It continues with the credit note and the client’s refund email.`
      : o.reason === 'credit-note'
      ? `Search Holded for the order number. If the credit note is there, set holded_credit_note_id on the refund and queue the job again. If it isn’t, remove creditStartedAt from the refund’s steps and queue the job again. The client gets the refund email when it finishes. ${REQUEUE_HOWTO}`
      : o.reason === 'credit-total'
      ? `Check the lines and tax keys on the draft in Holded and correct them, then queue the job again: it checks the total again, numbers that same draft and sends the client the refund email. It never posts a second one. ${REQUEUE_HOWTO}`
      : o.reason === 'stripe-failed' && o.creditNote
      ? `A credit note${o.creditNote.number ? ` ${o.creditNote.number}` : ''} was already issued for this refund. Don’t refund from POST /api/admin/orders/:id/refund: that issues a second credit note. Refund it again with POST /api/admin/refunds/${o.refundId}/retry: a new Stripe refund that reuses this credit note and sends the client the refund email.`
      : o.reason === 'stripe-failed' && o.creditNoteMaybe
      ? `A credit note may already exist in Holded for this refund: its creation started but no id was saved. Check Holded first. Don’t refund from POST /api/admin/orders/:id/refund: that can issue a second credit note. Refund it again with POST /api/admin/refunds/${o.refundId}/retry, which never posts a second credit note.`
      : o.reason === 'stripe-failed'
      ? 'Check the refund in the Stripe dashboard (the card may be closed), then refund again from the admin API, or by another route, if it is still due. The order’s status was not changed.'
      : 'Check the payment in the Stripe dashboard, then refund again from the admin API if it is still due.';
  const lines = [first, `Order: ${o.orderId}`, `Refund: ${o.refundId}`, ...(totals ? [totals] : []), next];
  const html = layout('A refund needs a person.', [
    p(esc(first)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(`Refund: <span style="${MONO}">${esc(o.refundId)}</span>`), ...(totals ? [p(esc(totals))] : []), p(esc(next)),
  ]);
  return { subject: `Refund needs attention: order #${o.number}`, preheader: 'A refund needs a person.', html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/** Admin notice: Stripe reports a refund on an order's charge that the site did not start (the dashboard). Internal copy. */
export function outsideRefundEmail(o: { orderId: string | null; number: number | null; chargeId: string; refunded: string; ours: string }): Email {
  const what = o.number !== null ? `order #${o.number}` : 'an unknown order';
  const first = `Stripe reports ${o.refunded} refunded on charge ${o.chargeId} (${what}). The site started ${o.ours} of that. The rest was refunded outside the site, in the Stripe dashboard.`;
  const next = 'The order’s status, the credit note and the client email are not changed by this. Record the refund in Holded and set the order’s status by hand if it needs it.';
  const lines = [first, ...(o.orderId ? [`Order: ${o.orderId}`] : []), next];
  const html = layout('A refund made in Stripe.', [p(esc(first)), ...(o.orderId ? [p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`)] : []), p(esc(next))]);
  return { subject: `Refund made in Stripe: ${what}`, preheader: 'A refund made in Stripe.', html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/**
 * Admin notice (plan 3b, Task 9: C2): Stripe reports a refund failed that matches no refund row of ours (not by its Stripe id,
 * not by its metadata.refundId among the rows with no Stripe id yet). Nothing on the site changed. Internal copy.
 */
export function refundUnmatchedEmail(o: { stripeRefundId: string; paymentIntent: string | null; amount: string }): Email {
  const first = `Stripe reports that refund ${o.stripeRefundId} of ${o.amount} failed, and it matches no refund the site started.`;
  const pi = `Payment intent: ${o.paymentIntent ?? 'unknown'}`;
  const next = 'Nothing on the site changed. Find the payment in the Stripe dashboard and check who made this refund. If it was made in the dashboard, settle it there and in Holded by hand.';
  const lines = [first, `Stripe refund: ${o.stripeRefundId}`, pi, next];
  const html = layout('A failed refund we can’t match.', [
    p(esc(first)), p(`Stripe refund: <span style="${MONO}">${esc(o.stripeRefundId)}</span>`), p(esc(pi)), p(esc(next)),
  ]);
  return { subject: `Failed refund matches no refund of ours: ${o.stripeRefundId}`, preheader: 'A failed refund we can’t match.', html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/* ---------- plan 3, Task 12: the day-60 notice ---------- */

/**
 * Admin notice (terms §7): an order still has no past inputs 60 days after payment. The site refunds nothing by itself;
 * Ros closes the order with a full refund from the admin API. Internal copy.
 */
export function inputs60DayEmail(o: { orderId: string; number: number }): Email {
  const lines = [
    `Order #${o.number} was paid 60 days ago and we still have no past inputs. The terms say we close the order and refund it in full (terms §7).`,
    `Order: ${o.orderId}`,
    'Nothing was refunded automatically. To close it, refund with reason "no_inputs" (POST /api/admin/orders/:id/refund): without amountMinor that refunds the whole order. If the client has asked for more time, leave it open.',
  ];
  const preheader = 'Close it and refund in full.';
  const html = layout(preheader, [p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(esc(lines[2]!))]);
  return { subject: `No inputs after 60 days: order #${o.number}`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/**
 * Admin notice (QA37): a payment landed on an order whose account had been deleted. The order is marked paid (the money was
 * received) and its invoice is issued as usual; nobody can receive the client emails, so Ros refunds it. Internal copy.
 */
export function paidAfterDeletionEmail(o: { orderId: string; number: number }): Email {
  const lines = [
    `Account deleted before the payment landed: refund order #${o.number}.`,
    `Order: ${o.orderId}`,
    'We recorded the payment and the order is paid, but its account no longer exists, so the client got no email. Refund it in full with reason "other" (POST /api/admin/orders/:id/refund, without amountMinor).',
  ];
  const preheader = 'The order is paid but has no account.';
  const html = layout(preheader, [p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(esc(lines[2]!))]);
  return { subject: `Refund order #${o.number}: account deleted before payment`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/**
 * Admin notice (QA38): 30 days after an order was created, Stripe has a completed Checkout Session for it but the site never
 * recorded the payment (the webhook and the return page both failed). The order stays as it is. Internal copy.
 */
export function paymentNotRecordedEmail(o: { orderId: string; number: number; sessionId: string }): Email {
  const lines = [
    `Payment taken but not recorded: order #${o.number}.`,
    `Order: ${o.orderId}`,
    `Session: ${o.sessionId}`,
    'Stripe says the checkout session was paid, but the order is still waiting for payment, so we left it in place. Check the payment in Stripe, then resend the checkout.session.completed event from the Stripe dashboard so the site records it.',
  ];
  const preheader = 'The order is still waiting for payment.';
  const html = layout(preheader, [
    p(esc(lines[0]!)), p(`Order: <span style="${MONO}">${esc(o.orderId)}</span>`), p(`Session: <span style="${MONO}">${esc(o.sessionId)}</span>`), p(esc(lines[3]!)),
  ]);
  return { subject: `Payment taken but not recorded: order #${o.number}`, preheader, html, text: `Datonum\n\n${lines.join('\n\n')}\n` };
}

/**
 * Email 9, "Custom quote" (board Emails #9, sent from the back-office). The board's "90-day payback guarantee" clause is left
 * out of its "It includes…" sentence (QA39): terms §9 covers S and M fixes only, and a custom line has no guarantee.
 * `scope` is "14 workflows, 61 AI nodes", `amount` is formatMinor of the quote (shown "ex. VAT"; an individual also gets the
 * row "For you, incl. 21% VAT", QB16), `delivery` "15 working days", `validUntil` a date such as "20 Jan 2027". `workflows` is
 * the count the quote covers ("We scanned all 14 workflows"), or null when the quote has none.
 */
export function customQuoteEmail(o: {
  workflows: number | null; scope: string; amount: string; delivery: string | null; validUntil: string; quoteUrl: string;
  /** QB16: an individual's amount with VAT, and the treatment's rate; null for a business, a 0% treatment or no billing row. */
  privateGross?: { amount: string; ratePct: number } | null;
}): Email {
  const n = o.workflows;
  const scanned = n === null ? 'We scanned your workflows.' : n === 1 ? 'We scanned your workflow.' : `We scanned all ${n} workflows.`;
  const preheader = n === null ? 'Fixed price.' : `Fixed price for ${n} ${n === 1 ? 'workflow' : 'workflows'}.`;
  const intro = `Thanks for sending the files. ${scanned} Here is the quote:`;
  const incl = 'It includes the same as a standard size: tested on your past inputs, cost checked on your invoice.';
  const rows: [string, string][] = [[o.scope || 'Custom fix', `${o.amount} ex. VAT`]];
  if (o.privateGross) rows.push([`For you, incl. ${o.privateGross.ratePct}% VAT`, o.privateGross.amount]);
  if (o.delivery) rows.push(['Delivery', o.delivery]);
  rows.push(['Valid until', o.validUntil]);
  const html = layout(preheader, [
    p(esc(intro)),
    { html: `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;margin:0 0 16px;">${rows.map(([l, v]) => row(l, v)).join('')}</table>` },
    p(esc(incl)),
    button('Accept and pay', o.quoteUrl),
  ]);
  const text = `Datonum

${intro}

${rows.map(([l, v]) => `${l}: ${v}`).join('\n')}

${incl}

Accept and pay: ${o.quoteUrl}
`;
  return { subject: 'Your quote for a custom size', preheader, html, text };
}
