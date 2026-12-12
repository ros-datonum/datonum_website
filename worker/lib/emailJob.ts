// The generic `email` job (plan 3, P43): every client email and admin notice of the order flow is queued with
// `enqueue(db, 'email', { template, …ids })` in the transaction that causes it, and sent here, out of the request. Each
// template turns the payload (ids only) into the messages to send, reading what it needs when the job runs; a template
// that cannot build its message yet (a PDF Holded did not give) throws, and the job is retried with the runner's backoff.
// Templates are registered by the module that owns them (Task 7: order-confirmed, other-paid-session, invoice-attention).
//
// Delivery is at least once: a send that succeeded but whose job update failed is sent again on the retry.
import type { Env } from '../env';
import { registerJob } from './jobs';
import { mailerFor, type MailMessage } from './mailer';

export type EmailTemplate = (env: Env, payload: Record<string, unknown>) => Promise<MailMessage[]>;

const templates = new Map<string, EmailTemplate>();

/** Sets the template `name` (a later call replaces it). */
export function registerEmailTemplate(name: string, render: EmailTemplate): void {
  templates.set(name, render);
}

export class UnknownTemplateError extends Error {
  override name = 'UnknownTemplateError';
}

/** The ADMIN_EMAILS addresses, trimmed, lower-cased, once each. */
export const adminAddresses = (env: Pick<Env, 'ADMIN_EMAILS'>): string[] =>
  [...new Set(env.ADMIN_EMAILS.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean))];

/** The `email` job: renders `payload.template` and sends each message. */
export async function runEmailJob(env: Env, payload: Record<string, unknown>): Promise<void> {
  const render = templates.get(String(payload.template));
  if (!render) throw new UnknownTemplateError(String(payload.template).slice(0, 60));
  const messages = await render(env, payload);
  const mailer = mailerFor(env);
  for (const m of messages) await mailer.send(m);
}

registerJob('email', runEmailJob);
