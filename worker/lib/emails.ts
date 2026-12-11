import type { Size } from '../../src/lib/quoteView';

export type Email = { subject: string; preheader: string; html: string; text: string };

const esc = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const NAVY = '#0B1F3A';
const TEAL = '#0F766E';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

type Block = { html: string };
const p = (inner: string): Block => ({
  html: `<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:${NAVY};">${inner}</p>`,
});
const button = (label: string, href: string): Block => ({
  html: `<table role="presentation" cellspacing="0" cellpadding="0" border="0" style="margin:8px 0 24px;"><tr><td style="background:${TEAL};border-radius:6px;"><a href="${esc(href)}" style="display:inline-block;padding:12px 20px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;">${esc(label)}</a></td></tr></table>`,
});
const small = (inner: string): Block => ({
  html: `<p style="margin:0 0 8px;font-size:14px;line-height:21px;color:#51627a;">${inner}</p>`,
});

function layout(preheader: string, blocks: Block[]): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"></head>
<body style="margin:0;padding:0;background:#ffffff;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#ffffff;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background:#ffffff;"><tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:560px;font-family:${FONT};color:${NAVY};">
<tr><td style="padding:0 0 24px;font-size:20px;line-height:24px;font-weight:700;color:${NAVY};">Datonum</td></tr>
<tr><td>
${blocks.map((b) => b.html).join('\n')}
</td></tr>
</table>
</td></tr></table>
</body></html>`;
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
