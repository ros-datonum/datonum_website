import type { Env } from '../env';
import { emailActivityFooter, emailActivityOf, emailActivityUrl } from './emailActivity';
import { ACTIVITY_MARK } from './emails';

export type MailMessage = {
  to: string;
  /** Copied recipients (Brevo `cc`), e.g. the billing address on email 3. */
  cc?: string[];
  subject: string;
  html: string;
  text: string;
  tags: string[];
  attachments?: { name: string; contentBase64: string }[];
  /** The sender for this message (`Name <a@b>` or an address); MAIL_FROM when absent (the marketing sender, plan 4). */
  from?: string;
  /** Where replies go (`Name <a@b>` or an address). */
  replyTo?: string;
  /** Extra headers, e.g. `List-Unsubscribe` and `List-Unsubscribe-Post` on marketing email. */
  headers?: Record<string, string>;
  /**
   * Email activity per recipient (lower-cased address -> true when that address's account has it on), set by ActivityMailer
   * from the database. Brevo gets `contactPixelTrackingConsent` for every recipient: true only for an address marked here.
   */
  activity?: Record<string, boolean>;
};

export interface Mailer {
  send(m: MailMessage): Promise<{ id: string }>;
}

/** Thrown when a message could not be sent. `status` is the provider HTTP status, or 0 for a network failure. */
export class MailError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'MailError';
    this.status = status;
  }
}

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

/** Parses `Name <email@host>` or a bare address. */
export function parseSender(from: string): { name?: string; email: string } {
  const m = /^\s*(?:"?([^"<]*?)"?\s*)?<([^>]+)>\s*$/.exec(from);
  if (m) {
    const name = m[1]?.trim();
    return name ? { name, email: m[2]!.trim() } : { email: m[2]!.trim() };
  }
  return { email: from.trim() };
}

/** A Brevo recipient: every one carries `contactPixelTrackingConsent`, true only when its own address consented. */
const recipient = (email: string, activity: Record<string, boolean> | undefined) => ({
  email,
  contactPixelTrackingConsent: activity?.[email.trim().toLowerCase()] === true,
});

export class BrevoMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(m: MailMessage): Promise<{ id: string }> {
    const body: Record<string, unknown> = {
      sender: parseSender(m.from ?? this.from),
      to: [recipient(m.to, m.activity)],
      ...(m.cc?.length ? { cc: m.cc.map((email) => recipient(email, m.activity)) } : {}),
      subject: m.subject,
      htmlContent: m.html,
      textContent: m.text,
      tags: m.tags,
    };
    if (m.replyTo) {
      const r = parseSender(m.replyTo);
      body.replyTo = r.name ? { email: r.email, name: r.name } : { email: r.email };
    }
    if (m.headers && Object.keys(m.headers).length) body.headers = m.headers;
    if (m.attachments?.length) {
      body.attachment = m.attachments.map((a) => ({ name: a.name, content: a.contentBase64 }));
    }
    let res: Response;
    try {
      res = await fetch(BREVO_URL, {
        method: 'POST',
        headers: { 'api-key': this.apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(body),
        // A mail provider that never answers must not hold a sign-in or a save open: a timeout is a MailError.
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new MailError('Mail provider unreachable', 0);
    }
    if (!res.ok) throw new MailError(`Mail provider rejected the message (HTTP ${res.status})`, res.status);
    const data = (await res.json().catch(() => ({}))) as { messageId?: string };
    return { id: data.messageId ?? '' };
  }
}

/** Test double: keeps every message in `sent`. */
export class MemoryMailer implements Mailer {
  readonly sent: (MailMessage & { id: string })[] = [];
  async send(m: MailMessage): Promise<{ id: string }> {
    const id = `mem-${this.sent.length + 1}`;
    this.sent.push({ ...m, id });
    return { id };
  }
  /** Forgets every message sent so far (the shared testMailer lives as long as the isolate). */
  reset(): void {
    this.sent.length = 0;
  }
}

/** Shared in-memory mailer used when BREVO_API_KEY is 'test', so tests can inspect `sent`. */
export const testMailer = new MemoryMailer();

/**
 * Every send goes through this (batch 4, item 5): it looks up whether the recipient has Email activity on, marks it on the
 * message (`activity`, read by BrevoMailer), and, when they do, adds the footer line with their revoke link: in place of the
 * layout's ACTIVITY_MARK (after the marketing footer), and as the last line of the text. Otherwise the mark is removed.
 * A message with more than one recipient (any cc) goes out untracked (review I1, owner ruling): Brevo sends one body to
 * everyone, so a notice and revoke link for one person would reach the others, and a consenting copied address would be
 * tracked with no notice. Every recipient is then false and there is no footer line.
 */
export class ActivityMailer implements Mailer {
  constructor(
    readonly inner: Mailer,
    private readonly env: Pick<Env, 'DB' | 'SITE_URL' | 'CODE_PEPPER'>,
  ) {}

  async send(m: MailMessage): Promise<{ id: string }> {
    const all = [m.to, ...(m.cc ?? [])].map((e) => e.trim().toLowerCase());
    const single = new Set(all).size === 1;
    const on = single ? await emailActivityOf(this.env.DB, all) : new Map<string, string>();
    const activity = Object.fromEntries(all.map((e) => [e, on.has(e)]));
    const userId = on.get(all[0]!);
    let { html, text } = m;
    if (userId) {
      const footer = emailActivityFooter(emailActivityUrl(this.env, userId));
      html = html.includes(ACTIVITY_MARK)
        ? html.replace(ACTIVITY_MARK, footer.block.html)
        : html.includes('</body>') ? html.replace('</body>', `${footer.block.html}\n</body>`) : `${html}\n${footer.block.html}`;
      text = `${text.trimEnd()}\n\n${footer.text}\n`;
    } else html = html.replace(ACTIVITY_MARK, '');
    return this.inner.send({ ...m, html, text, activity });
  }
}

/** The mailer for `env`: Brevo (or the in-memory test mailer for the key 'test'), always behind ActivityMailer. */
export function mailerFor(env: Pick<Env, 'BREVO_API_KEY' | 'MAIL_FROM' | 'DB' | 'SITE_URL' | 'CODE_PEPPER'>): Mailer {
  return new ActivityMailer(env.BREVO_API_KEY === 'test' ? testMailer : new BrevoMailer(env.BREVO_API_KEY, env.MAIL_FROM), env);
}
