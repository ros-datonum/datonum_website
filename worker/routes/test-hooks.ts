import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { normalizeEmail } from '../lib/codes';
import { fail, json } from '../lib/http';
import { testMailer } from '../lib/mailer';

// Test-only: lets the e2e suite read the sign-in code the in-memory mailer "sent". Answers only when
// TEST_HOOKS is exactly '1' (set by playwright.portal.config.ts for wrangler dev); everywhere else it is a plain 404.
export const testHooks = new Hono<AppEnv>();

testHooks.use('*', async (c, next) => {
  if (c.env.TEST_HOOKS !== '1') return fail(c, 404, 'not_found');
  await next();
});

testHooks.get('/last-code', (c) => {
  const email = normalizeEmail(c.req.query('email'));
  const mail = email ? [...testMailer.sent].reverse().find((m) => m.to.toLowerCase() === email) : undefined;
  const m = mail ? /(\d{3}) (\d{3})/.exec(mail.text) : null;
  if (!m) return fail(c, 404, 'not_found');
  c.header('Cache-Control', 'no-store');
  return json(c, { code: m[1]! + m[2]! });
});

// The last message the in-memory mailer "sent" to an address: lets the e2e suite check the report email.
testHooks.get('/last-mail', (c) => {
  const email = normalizeEmail(c.req.query('email'));
  const mail = email ? [...testMailer.sent].reverse().find((m) => m.to.toLowerCase() === email && !/sign-in code/.test(m.subject)) : undefined;
  if (!mail) return fail(c, 404, 'not_found');
  c.header('Cache-Control', 'no-store');
  return json(c, { subject: mail.subject, text: mail.text });
});
