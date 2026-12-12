import type { Env } from '../env';

export type MailMessage = {
  to: string;
  /** Copied recipients (Brevo `cc`), e.g. the billing address on email 3. */
  cc?: string[];
  subject: string;
  html: string;
  text: string;
  tags: string[];
  attachments?: { name: string; contentBase64: string }[];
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

export class BrevoMailer implements Mailer {
  constructor(
    private readonly apiKey: string,
    private readonly from: string,
  ) {}

  async send(m: MailMessage): Promise<{ id: string }> {
    const body: Record<string, unknown> = {
      sender: parseSender(this.from),
      to: [{ email: m.to }],
      ...(m.cc?.length ? { cc: m.cc.map((email) => ({ email })) } : {}),
      subject: m.subject,
      htmlContent: m.html,
      textContent: m.text,
      tags: m.tags,
    };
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

export function mailerFor(env: Pick<Env, 'BREVO_API_KEY' | 'MAIL_FROM'>): Mailer {
  if (env.BREVO_API_KEY === 'test') return testMailer;
  return new BrevoMailer(env.BREVO_API_KEY, env.MAIL_FROM);
}
