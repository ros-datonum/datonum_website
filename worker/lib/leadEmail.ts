// The lead email from the back office (plan 4, Task 12): a prefilled draft for one account and the send. The draft fills the
// settings template (Settings > marketing) from the account's own workflow: the one with the most hotspots. `savingPerMonth` is
// the report's estimate for that workflow (the dollar view's "saved", src/lib/spend.ts), left empty when the report shows none;
// it is in USD list prices like the report, whatever the billing currency. `price` is the current settings price for the size,
// in the billing currency (USD when there is no billing row or no price in that currency).
// The send goes straight through the Mailer, not the email job: the admin needs the result at once. A Mailer error records
// nothing. `users.marketing_last_sent_at` (W13) is only the time of the last send, the base of the 24-hour confirmation.
import type { Env } from '../env';
import { fillTemplate, type Size } from '../../src/lib/settings';
import { formatPrice } from '../../src/lib/quoteView';
import { reportRuns } from '../../src/lib/n8nView';
import { estimatedMonthlySaving } from '../../src/lib/spend';
import type { N8nWorkflow, ScanResult } from '../../src/lib/scanner/scan';
import type { Currency } from '../../src/lib/currency';
import { publishAdmin } from './bus';
import { esc, layout, marketingFooter, p } from './emails';
import { mailerFor } from './mailer';
import { loadMarketing, marketingEligible, unsubscribePostUrl, unsubscribeUrl, type MarketingState } from './marketing';
import { currentSettings } from './settings';

export const LEAD_REPEAT_MS = 24 * 3_600_000;
export const MAX_SUBJECT = 150;
export const MAX_TEXT = 5000;

export type LeadDraft = { to: string; subject: string; text: string; marketing: MarketingState; lastSentAt: number | null };

type Wf = {
  name: string; fileName: string | null; size: string | null; hotspots: number | null; resultJson: string | null; r2Key: string | null;
  runs: number | null; agentModel: string | null; n8nRuns: number | null; n8nRunsAt: number | null;
};

/** The first word of the account's name; empty when there is none. */
export const firstNameOf = (name: string | null): string => (name ?? '').trim().split(/\s+/)[0] ?? '';

async function savingOf(env: Env, w: Wf): Promise<number | null> {
  if (!w.r2Key || !w.resultJson) return null;
  try {
    const obj = await env.FILES.get(w.r2Key);
    if (!obj) return null;
    const runs = reportRuns({ runsPerMonth: w.runs, n8nRunsPerMonth: w.n8nRuns, n8nRunsAt: w.n8nRunsAt }).runs;
    return estimatedMonthlySaving(await obj.json<N8nWorkflow>(), JSON.parse(w.resultJson) as ScanResult, runs, w.agentModel);
  } catch {
    return null;
  }
}

/** The draft for the account `userId`, or null when there is no such account. */
export async function leadDraft(env: Env, userId: string): Promise<LeadDraft | null> {
  const u = await env.DB.prepare('select email, name from users where id = ?').bind(userId).first<{ email: string; name: string | null }>();
  if (!u) return null;
  const [{ state, lastSentAt }, settings, billing, wf] = await Promise.all([
    loadMarketing(env.DB, userId),
    currentSettings(env),
    env.DB.prepare('select currency from billing where user_id = ?').bind(userId).first<{ currency: Currency }>(),
    env.DB.prepare(
      `select name, file_name as "fileName", size, hotspots, result_json as "resultJson", r2_key as "r2Key", runs_per_month as "runs",
              agent_model as "agentModel", n8n_runs_per_month as "n8nRuns", n8n_runs_at as "n8nRunsAt"
         from workflows where user_id = ? order by hotspots desc nulls last, created_at, id limit 1`,
    ).bind(userId).first<Wf>(),
  ]);
  const vars: Record<string, string> = { firstName: firstNameOf(u.name), workflow: '', hotspots: '', savingPerMonth: '', size: '', price: '' };
  if (wf) {
    vars.workflow = wf.fileName || wf.name;
    vars.hotspots = String(wf.hotspots ?? 0);
    const saving = await savingOf(env, wf);
    if (saving !== null) vars.savingPerMonth = formatPrice(Math.round(saving), 'USD');
    if (wf.size === 'S' || wf.size === 'M' || wf.size === 'L') {
      const size: Size = wf.size;
      vars.size = size;
      const own = billing ? settings.prices[size][billing.currency] : null;
      const usd = settings.prices[size].USD;
      vars.price = own !== null && own !== undefined && billing ? formatPrice(own, billing.currency) : formatPrice(usd, 'USD');
    }
  }
  return {
    to: u.email, subject: fillTemplate(settings.marketing.subject, vars), text: fillTemplate(settings.marketing.text, vars),
    marketing: state, lastSentAt,
  };
}

export type SendResult =
  | { ok: true }
  | { ok: false; status: 404 | 403 | 409 | 502; error: 'not_found' | 'not_eligible' | 'sent_recently' | 'send_failed'; lastSentAt?: number };

/** One plain paragraph per blank-line block, a line break per newline inside it. */
const paragraphs = (text: string) => text.split(/\n{2,}/).filter((b) => b.trim()).map((b) => p(esc(b.trim()).replace(/\n/g, '<br>')));

/**
 * Sends the lead email to `userId`: re-checks that the account may get marketing email, asks for a confirmation when one went
 * within 24 hours, sends from the configured marketing sender with the unsubscribe footer and the List-Unsubscribe headers,
 * then records the time. A Mailer error is `send_failed` and nothing is recorded.
 */
export async function sendLeadEmail(env: Env, userId: string, o: { subject: string; text: string; confirmRepeat: boolean }, now = Date.now()): Promise<SendResult> {
  const u = await env.DB.prepare('select email from users where id = ?').bind(userId).first<{ email: string }>();
  if (!u) return { ok: false, status: 404, error: 'not_found' };
  const { state, lastSentAt } = await loadMarketing(env.DB, userId);
  if (!marketingEligible(state)) return { ok: false, status: 403, error: 'not_eligible' };
  if (!o.confirmRepeat && lastSentAt !== null && now - lastSentAt < LEAD_REPEAT_MS) return { ok: false, status: 409, error: 'sent_recently', lastSentAt };

  const { marketing } = await currentSettings(env);
  const footer = marketingFooter(unsubscribeUrl(env, userId));
  const replyTo = (env.ADMIN_EMAILS ?? '').split(',').map((s) => s.trim()).find(Boolean);
  try {
    await mailerFor(env).send({
      to: u.email,
      subject: o.subject,
      html: layout(o.subject, [...paragraphs(o.text), footer.block]),
      text: `${o.text.trim()}\n\n${footer.text}\n`,
      tags: ['lead-email'],
      from: `${marketing.senderName} <${marketing.senderEmail}>`,
      ...(replyTo ? { replyTo } : {}),
      headers: {
        'List-Unsubscribe': `<${unsubscribePostUrl(env, userId)}>, <mailto:${marketing.senderEmail}?subject=unsubscribe>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
  } catch {
    return { ok: false, status: 502, error: 'send_failed' };
  }
  await env.DB.prepare('update users set marketing_last_sent_at = ? where id = ?').bind(now, userId).run();
  publishAdmin({ type: 'admin', change: 'client', userId });
  return { ok: true };
}
